/**
 * IssuedLetter.controller.js — issuing a letter to a person.
 *
 * THE MODEL (plan §6): HTML IS CANONICAL, THE PDF IS A MATERIALIZATION.
 * Issuing renders the canonical HTML, allocates the reference number and writes
 * `status: 'issued'` — with no browser anywhere in the path. The PDF is produced later by
 * the first browser that opens the letter. A null `filePath` therefore NEVER means
 * "not issued"; every query here is written accordingly.
 *
 * ORDER OF OPERATIONS matters and is deliberate:
 *   validate everything → render → allocate the number → persist
 * The reference number is allocated LAST, and only for a letter that is actually being
 * issued. It is a monotonic per-org counter, so allocating it before a validation failure
 * or a render error would burn a number and leave a permanent gap in a legally-numbered
 * series that an auditor will ask about.
 *
 * Approval, likewise, allocates nothing: a letter awaiting approval carries no reference
 * number, so a rejected letter never consumes one.
 *
 * See Docs/LETTER_TEMPLATE_ENGINE_PLAN.md Phase 3.
 */

import mongoose from 'mongoose';
import { IssuedLetter } from '../models/IssuedLetter.model.js';
import { LetterType, LETTER_APPROVER_USER_TYPES } from '../models/LetterType.model.js';
import { Template } from '../models/Template.model.js';
import { Employee } from '../models/Employee.model.js';
import { Candidate } from '../models/Candidate.model.js';
import { JobApplication } from '../models/JobApplication.model.js';
import { Organization } from '../models/Organization.model.js';
import { GeneratedDocument } from '../models/GeneratedDocument.model.js';
import { EmployeeDocument, EMPLOYEE_DOCUMENT_TYPES } from '../models/EmployeeDocument.model.js';
import { saveFile } from '../utils/fileStore.js';
import { generateDocument, previewDocument } from '../services/DocumentGenerator.service.js';
import { allocateReferenceNumber } from '../services/LetterNumber.service.js';
import { breakupFromComponents, applyHikeToComponents } from '../services/CtcBreakup.service.js';
import { notifyLetterIssued, notifyApproverAssigned } from '../services/LetterDelivery.service.js';
import { subjectVisibleFilter, isVisibleToSubject, isHeldFromSubject } from '../utils/letterVisibility.js';
import { validatePromptValues } from '../utils/letterPrompts.js';
import { resolveLetterScopeOrgIds, buildLetterScopeFilter, buildLetterTypeScopeFilter, mergeByScopePrecedence, pickDesignForType } from '../utils/letterScope.js';
import { guardOrgScope, isOrgInScope } from '../utils/orgScopeGuard.js';
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds } from '../utils/hierarchy.js';
import { str } from '../utils/requestCoerce.js';
import { getModuleToggle } from '../utils/orgFeatureToggles.js';
import { logAction } from '../utils/logger.js';

const bad = (res, message, extra = {}) =>
    res.status(400).json({ success: false, message, ...extra });

/** The org a letter is issued for: explicit (Admin) → the caller's own. */
const resolveOrgID = (req) =>
    req.body.organizationID || req.query.organizationID || req.ORGID || null;

/**
 * The letter type, restricted to what this org may USE (own → ancestors → system).
 * Without the scope filter an org could issue under another tenant's letter type — and
 * therefore under that tenant's numbering series.
 */
const resolveScopedLetterType = async (orgID, letterTypeID) => {
    const scopeOrgIds = await resolveLetterScopeOrgIds(orgID);
    return LetterType.findOne({
        _id: letterTypeID,
        ...buildLetterTypeScopeFilter(scopeOrgIds),
    }).lean();
};

/**
 * The design to issue with: this org's own published design outranks an inherited or
 * system one. Only PUBLISHED designs are issuable — a draft is by definition unfinished,
 * and silently issuing one is how an unreviewed letter reaches an employee.
 *
 * RESOLVED BY LETTER-TYPE **KEY**, NOT BY _id — the same decision, for the same reason,
 * as LetterNumberSeries. An org that clones a system letter type to customise it gets a
 * NEW _id, while the shipped design still points at the SYSTEM type's _id. Matching on
 * _id alone would mean "Customise this letter type" silently detached its design, and the
 * next issue would fail with "no published design exists" for a type that visibly has one.
 */
const resolveDesign = async (orgID, letterType, explicitTemplateID) => {
    const scopeOrgIds = await resolveLetterScopeOrgIds(orgID);
    // Org-owned designs only. A system-default letter design is a retired concept, and a
    // stale backend copy re-seeding one must never become the design a company issues with.
    const scopeFilter = buildLetterTypeScopeFilter(scopeOrgIds);

    if (explicitTemplateID) {
        const chosen = await Template.findOne({
            _id: explicitTemplateID,
            status: 'published',
            ...scopeFilter,
        }).lean();
        return chosen || null;
    }

    // Every letter type in scope sharing this key — the org's own clone AND the ancestor
    // or system row it was cloned from.
    const sameKeyTypes = await LetterType.find({ key: letterType.key, ...scopeFilter })
        .select('_id').lean();
    const typeIds = sameKeyTypes.map(t => t._id);
    if (!typeIds.length) typeIds.push(letterType._id);

    const candidates = await Template.find({
        letterTypeID: { $in: typeIds },
        status: 'published',
        ...scopeFilter,
    }).lean();
    if (!candidates.length) return null;

    // Collapse to one design using the shared precedence rule (exact org > nearest
    // ancestor > system) rather than re-deriving it here. The ranking AND its tie-break now
    // live in `pickDesignForType` (utils/letterScope.js), because the letter gallery has to
    // answer the same question for thirty-five types at once and a second copy of this rule
    // would drift — it already had, in three separate ways, before it was extracted.
    return pickDesignForType(candidates, letterType, scopeOrgIds);
};

/**
 * Resolve WHO the letter is for, and therefore which org owns it.
 *
 * Two subject kinds, deliberately handled by one function so issuance has exactly one
 * notion of "the subject" and the org rule cannot drift between them:
 *
 *  • `employee`  — the ordinary case; the employer org owns the letter.
 *  • `candidate` — an offer letter goes to someone with NO Employee record, so the org
 *    comes from the JobApplication (or Candidate) instead. Addressed by
 *    `jobApplicationID` in preference to `candidateID`: the application is what carries
 *    the job, the CTC and the joining date that an offer letter actually prints, and a
 *    bare candidate with no application resolves a name and nothing else.
 *
 * Returns a discriminated result rather than throwing, so the caller keeps ownership of
 * the status codes (400 vs 404 vs the org-scope 403 `guardOrgScope` writes itself).
 */
const resolveLetterSubject = async ({ employeeID, jobApplicationID, candidateID }) => {
    const valid = (v) => v && mongoose.Types.ObjectId.isValid(v);

    if (valid(employeeID)) {
        const employee = await Employee.findById(employeeID)
            .select('firstname lastname email empCode organizationID').lean();
        if (!employee) return { notFound: 'Employee not found' };
        if (!employee.organizationID) {
            return { error: 'This employee has no organisation, so no letterhead or numbering series can be resolved.' };
        }
        return {
            kind: 'employee',
            organizationID: employee.organizationID,
            employee,
            subject: {
                kind: 'employee',
                employeeID,
                snapshotName: `${str(employee.firstname)} ${str(employee.lastname)}`.trim(),
                snapshotEmail: str(employee.email),
                snapshotEmpCode: str(employee.empCode),
            },
        };
    }

    if (valid(jobApplicationID)) {
        const app = await JobApplication.findById(jobApplicationID)
            .select('candidateName candidateEmail candidate organizationID').lean();
        if (!app) return { notFound: 'Job application not found' };
        if (!app.organizationID) {
            return { error: 'This application has no organisation, so no letterhead or numbering series can be resolved.' };
        }
        return {
            kind: 'candidate',
            organizationID: app.organizationID,
            employee: null,
            jobApplication: app,
            subject: {
                kind: 'candidate',
                jobApplicationID,
                candidateID: app.candidate || (valid(candidateID) ? candidateID : null),
                snapshotName: str(app.candidateName),
                snapshotEmail: str(app.candidateEmail),
            },
        };
    }

    if (valid(candidateID)) {
        const cand = await Candidate.findById(candidateID)
            .select('fullName email organizationID').lean();
        if (!cand) return { notFound: 'Candidate not found' };
        if (!cand.organizationID) {
            return { error: 'This candidate has no organisation, so no letterhead or numbering series can be resolved.' };
        }
        return {
            kind: 'candidate',
            organizationID: cand.organizationID,
            employee: null,
            subject: {
                kind: 'candidate',
                candidateID,
                snapshotName: str(cand.fullName),
                snapshotEmail: str(cand.email),
            },
        };
    }

    return { error: 'A valid employeeID, jobApplicationID or candidateID is required — a letter must have a subject' };
};

/**
 * Prove that every `employee`-typed prompt answer names a REAL person this letter is
 * allowed to name.
 *
 * `utils/letterPrompts.js` deliberately stays pure (no DB), so it can only check the
 * 24-hex SHAPE of the id. That leaves the interesting half here: an id that resolves to
 * nobody renders as a blank on the letter, and an id belonging to an unrelated tenant
 * would print THAT tenant's employee's name onto this company's legal document — a
 * cross-tenant name leak through a field the UI presents as a dropdown.
 *
 * The permitted set is the employer org's own TREE (ancestors + self + descendants), not
 * just the employer org: a reporting manager can legitimately sit at the parent company
 * or a subsidiary (see Organization.allowCrossOrgManagers), but never outside the group.
 *
 * @returns {Promise<string[]>} human-readable errors; empty means every reference is fine
 */
const validateEmployeeAnswers = async (promptFields, values, letterOrgID, subjectEmployeeID = null) => {
    const keys = (promptFields || [])
        .filter(f => f?.type === 'employee' && values[f.key])
        .map(f => ({ key: f.key, label: f.label || f.key }));
    if (!keys.length) return [];

    const [ancestors, descendants] = await Promise.all([
        fetchAncestorOrganizationIds(letterOrgID),
        fetchDescendantOrganizationIds(letterOrgID),
    ]);
    const permitted = new Set([letterOrgID, ...ancestors, ...descendants].map(String));

    const ids = [...new Set(keys.map(k => String(values[k.key])))];
    const rows = await Employee.find({ _id: { $in: ids } })
        .select('organizationID').lean();
    const byId = new Map(rows.map(r => [String(r._id), r]));

    const errors = [];
    for (const { key, label } of keys) {
        // Nobody reports to themselves. Without this the letter reads "Dear Navneet Jain …
        // you will report to Navneet Jain" — it renders perfectly, validates perfectly, and
        // is nonsense on a legal document. The UI hides the subject from the picker; this
        // is the rule, not the convenience.
        if (subjectEmployeeID && String(values[key]) === String(subjectEmployeeID)) {
            errors.push(`"${label}" cannot be the same person the letter is addressed to`);
            continue;
        }
        const row = byId.get(String(values[key]));
        if (!row || !permitted.has(String(row.organizationID))) {
            // One message for both cases on purpose: "no such employee" and "an employee
            // you may not reference" must not be distinguishable, or this becomes a probe
            // for which ObjectIds exist on the platform.
            errors.push(`"${label}" must be an employee of this organisation`);
        }
    }
    return errors;
};

/**
 * Point the ATS at the letter that was just issued for its candidate.
 *
 * Deliberately narrow — it links, it does not ADVANCE THE PIPELINE. Issuing the document
 * and extending the offer are two different decisions by two different people: "Send
 * offer" (JobApplication.controller.js `HandleSendOffer`) is what emails the candidate
 * and sets `offerStatus: 'sent'`, and silently doing that here would email a candidate the
 * moment HR generated a draft-quality letter for internal review.
 *
 * `offerLetterUrl` is left alone when the PDF does not exist yet; `HandleAttachLetterPdf`
 * backfills it at materialization. `offerLetterIssuedLetterID` is the field that means
 * "an offer letter exists" — see the model comment.
 */
/**
 * WHO IS THIS LETTER'S APPROVER, resolved ONCE at raise time and snapshotted.
 *
 * `permission` mode returns nothing — the letter is approvable by anyone holding the
 * type's `approverPermission`, which is what the route already enforces and what every
 * letter raised before this feature carries.
 *
 * `user` mode names a person. The snapshot matters: reading the letter type again at
 * approve time would mean that editing the type re-routes letters somebody has already
 * been told to approve, and a letter routed to someone who has since been removed from
 * the type would become unapprovable by anyone. VisitSchedule and ProfileUpdateRequest
 * both froze the routing decision for the same reason.
 *
 * A named approver who cannot be found is treated as NO routing rather than as an error:
 * a letter that no one is able to approve is worse than one anybody with the permission
 * can. The fallback is logged so it is not silent.
 */
const resolveAssignedApprover = async (letterType, letterOrgID) => {
    const policy = letterType?.policy || {};
    if (policy.approverMode !== 'user' || !policy.approverUserID) return null;

    const type = LETTER_APPROVER_USER_TYPES.includes(policy.approverUserType)
        ? policy.approverUserType
        : 'HumanResources';
    try {
        if (type === 'Admin') {
            const { Admin } = await import('../models/Admin.model.js');
            const admin = await Admin.findById(policy.approverUserID).select('firstname lastname').lean();
            if (!admin) {
                console.error(`[Letter] Named Admin approver ${policy.approverUserID} for "${letterType.key}" no longer exists — falling back to permission-based approval.`);
                return null;
            }
            return {
                assignedApproverID: policy.approverUserID,
                assignedApproverType: 'Admin',
                assignedApproverName: `${str(admin.firstname)} ${str(admin.lastname)}`.trim(),
            };
        }

        const { HumanResources } = await import('../models/HR.model.js');
        const person = await HumanResources.findById(policy.approverUserID)
            .select('firstname lastname organizationID').lean();
        if (!person) {
            console.error(`[Letter] Named approver ${policy.approverUserID} for "${letterType.key}" no longer exists — falling back to permission-based approval.`);
            return null;
        }

        // ── RE-CHECK THE SCOPE AT ISSUE TIME, not just at configure time ──
        // The letter type is configured once; letters are issued for years. In between the
        // approver can be TRANSFERRED to another company in the group, and an inherited
        // letter type is used by orgs that were never the one it was configured against —
        // a subsidiary issuing under its parent's type would otherwise be routed to
        // someone `guardOrgScope` will refuse, and the letter would sit pending forever.
        //
        // Eligible = the letter's own org + its ANCESTORS, because approving requires
        // letterOrg ∈ {callerOrg} ∪ descendants(callerOrg), i.e. callerOrg is the letter's
        // org or sits above it. See HandleGetApproverCandidates for the full derivation.
        const ancestors = await fetchAncestorOrganizationIds(letterOrgID);
        const eligible = new Set([String(letterOrgID), ...ancestors.map(String)]);
        if (!eligible.has(String(person.organizationID))) {
            // Degrade to permission-based approval rather than routing to someone who
            // would be refused: a letter anyone with LETTER_APPROVE can release is far
            // better than one that is stuck forever. Loud, because it is a misconfiguration.
            console.error(`[Letter] Named approver ${policy.approverUserID} for "${letterType.key}" is outside the approval scope of org ${letterOrgID} — falling back to permission-based approval.`);
            return null;
        }

        return {
            assignedApproverID: policy.approverUserID,
            assignedApproverType: 'HumanResources',
            assignedApproverName: `${str(person.firstname)} ${str(person.lastname)}`.trim(),
        };
    } catch (e) {
        console.error(`[Letter] Could not resolve named approver for "${letterType.key}":`, e.message);
        return null;
    }
};

/** The principal acting on a letter. Approving sits behind VerifyHRorAdminToken. */
const actingUserID = (req) => req.HRid || req.AdminId || null;

/**
 * The acting principal's display name, for the letter's audit trail.
 *
 * Both HR users and platform Admins carry firstname/lastname, and which collection to look
 * in is decided by which id the auth middleware set — not by req.Role, which is a label.
 */
const resolveActorName = async (req) => {
    try {
        if (req.HRid) {
            const { HumanResources } = await import('../models/HR.model.js');
            const hr = await HumanResources.findById(req.HRid).select('firstname lastname').lean();
            return hr ? `${str(hr.firstname)} ${str(hr.lastname)}`.trim() : '';
        }
        if (req.AdminId) {
            const { Admin } = await import('../models/Admin.model.js');
            const a = await Admin.findById(req.AdminId).select('firstname lastname').lean();
            return a ? `${str(a.firstname)} ${str(a.lastname)}`.trim() : '';
        }
    } catch { /* a missing name must never fail an approval */ }
    return '';
};

/**
 * A letter routed to a NAMED person may only be actioned by that person.
 *
 * Without this the routing would be decorative: the notification would go to one HR while
 * any other holder of LETTER_APPROVE could still release the letter. Same enforcement
 * shape as ProfileUpdateRequest's manager check.
 */
const approverDenial = (letter, req) => {
    const assigned = letter?.approval?.assignedApproverID;
    if (!assigned) return null;

    // The stored type has to be compared, not just the id. `req.HRid` and `req.AdminId` are
    // ids from two DIFFERENT collections, and `actingUserID` collapses them into one value —
    // so without this an Admin whose _id happened to equal the named HR's _id would pass.
    // Unlikely, but "unlikely" is not an access rule.
    const assignedType = letter.approval.assignedApproverType || 'HumanResources';
    const callerType = req.HRid ? 'HumanResources' : (req.AdminId ? 'Admin' : '');
    const caller = actingUserID(req);
    if (caller && String(assigned) === String(caller) && assignedType === callerType) return null;

    // ── BREAK GLASS ──
    // A letter routed to someone who has since left the company would otherwise be
    // permanently unapprovable AND unrejectable — a numbered legal series stuck forever,
    // fixable only by editing the database. The platform super-admin (cross-tenant by
    // design) can override. It is logged by the caller like any other approval, so the
    // override is visible rather than silent.
    if (req.AdminId && !req.ORGID) return null;

    return `This letter was routed to ${letter.approval.assignedApproverName || 'a specific approver'} — only they can action it.`;
};

const linkOfferLetterToApplication = async (jobApplicationID, issued) => {
    const set = { 'offer.offerLetterIssuedLetterID': issued._id };
    if (issued.filePath) set['offer.offerLetterUrl'] = issued.filePath;
    await JobApplication.updateOne({ _id: jobApplicationID }, { $set: set });
};

/**
 * ISSUE ONE LETTER — the whole pipeline for a single subject, res-free.
 *
 * Bulk issuance and single issuance run THIS, not two similar copies. That is not tidiness:
 * the order of operations here (validate → pre-flight render → allocate → canonical render
 * → persist) is what keeps a failure from burning a reference number, and a second
 * implementation would eventually get that order wrong for one of the two paths.
 *
 * Returns a plain result object instead of writing a response, because in a bulk run a
 * per-subject failure is a ROW IN A REPORT, not the end of the request. `status` maps to
 * an HTTP code only at the single-issue call site.
 *
 * @returns {Promise<{ok: boolean, status?: number, message?: string, letter?: object,
 *                    ignored?: string[], pending?: boolean}>}
 */
export const issueOneLetter = async ({
    req, letterTypeID, templateID = null, brandProfileID = null,
    employeeID = null, jobApplicationID = null, candidateID = null,
    promptValues = {}, batchID = null,
    // Set only by the lifecycle auto-trigger path (services/LetterTrigger.service.js).
    // They are provenance, not inputs: nothing about the letter changes because of them,
    // but "why does this employee have this letter?" becomes answerable.
    triggerEvent = '', triggerSourceID = null,
    // Bulk resolves the type and design ONCE for the whole batch — they are identical for
    // every subject in the same org, and re-resolving them per subject turns a 50-employee
    // run into 100+ redundant scope queries.
    preResolved = null,
    // Render and store the PDF inline, right after issuing.
    //
    // ON for a single issue: the operator gets a filed, downloadable document in the same
    // action, instead of a letter that only becomes a PDF when somebody later remembers to
    // open the Pending tray.
    //
    // OFF for BULK, deliberately. Rendering is cheap (~30 ms) but the blob write is a
    // network round trip, and 25 of them would add seconds to a request whose whole design
    // is to stay short (see BULK_MAX_SUBJECTS). Bulk keeps the plan §6 property — every
    // letter fully issued with nothing in the path — and the batch is materialized
    // afterwards in ONE call to /materialize-pending.
    autoMaterialize = true,
}) => {
    if (!letterTypeID || !mongoose.Types.ObjectId.isValid(letterTypeID)) {
        return { ok: false, status: 400, message: 'A valid letterTypeID is required' };
    }

    // ── THE SUBJECT IS RESOLVED FIRST, AND THE SUBJECT DECIDES THE ORG ──
    // A platform Admin is cross-tenant by design and carries NO req.ORGID, so demanding an
    // organizationID up front made the whole module unusable for them. It is also
    // unnecessary: the letter belongs to the subject's org (see below), so the SUBJECT is
    // the org context. The scope check then enforces the real rule — own org + descendants
    // for an HR, unrestricted for an Admin — using the same helper as every other
    // controller instead of a hand-rolled check.
    //
    // Two subject kinds, resolved by the same rule. An offer letter goes to a CANDIDATE
    // who has no Employee record at all, so "the employee decides the org" had to become
    // "the subject decides the org".
    const subjectRef = await resolveLetterSubject({ employeeID, jobApplicationID, candidateID });
    if (subjectRef.error) return { ok: false, status: 400, message: subjectRef.error };
    if (subjectRef.notFound) return { ok: false, status: 404, message: subjectRef.notFound };

    // `isOrgInScope`, not `guardOrgScope`: the res-writing wrapper would end a BULK request
    // on the first out-of-scope subject instead of reporting that one row as denied.
    if (!(await isOrgInScope(req, subjectRef.organizationID))) {
        return { ok: false, status: 403, message: 'You are not authorized to act on a record outside your organization.' };
    }

    // ── THE LETTER BELONGS TO THE SUBJECT'S ORG, NOT TO THE ISSUER ──
    // A parent-company HR may legitimately issue for a subsidiary's employee. The resolver
    // ALREADY builds the letterhead, address and signatories from the employee's own org
    // (VariableResolver: "the document is ABOUT the employee"), so if the rest of issuance
    // used the caller's org instead, one letter would carry three different companies'
    // identities:
    //   • the subsidiary's letterhead,
    //   • a reference number from the PARENT's series, with the parent's prefix,
    //   • history owned by the parent, so the subsidiary's own HR could never see the
    //     letter issued to their own employee.
    // Everything below therefore keys off the subject's org.
    const letterOrgID = String(subjectRef.organizationID);

    // Org-level module gate. This is the ONE place both the human-driven routes
    // (POST /issue, /issue-bulk — which also carry their own requireOrgFeature route
    // guard as defense-in-depth) AND every lifecycle automation trigger
    // (services/LetterTrigger.service.js runTrigger/issueLetterByKey, called from
    // Probation/Resignation/Appraisal/ExitChecklist/FullFinalSettlement/SalaryRevision/
    // hire-bridge/cron) actually funnel through — gating only the routes would leave
    // automation free to keep minting letters after an org turns this off. Admin bypasses
    // (cross-tenant by design); fails OPEN on a lookup error, matching requireOrgFeature.js.
    if (req?.Role !== 'Admin') {
        const org = await Organization.findById(letterOrgID)
            .select('featuresConfig.moduleToggles').lean().catch(() => null);
        if (org && !getModuleToggle(org, 'lettersModuleEnabled', { legacyPath: null, defaultOn: true })) {
            return { ok: false, status: 403, message: 'The Letters & Documents module is turned off for this organization.' };
        }
    }

    // The type must be one the SUBJECT'S ORG may use (own → ancestors → system). Scoping by
    // that org rather than the caller is what makes this work for an Admin, who has no org
    // scope of their own, and it is a superset of the caller's view for this subject — a
    // subsidiary inherits its parent's types.
    //
    // `preResolved` is only reused when it is for the SAME org. A bulk run that spans a
    // parent and its subsidiary must not silently issue the parent's design and numbering
    // to the subsidiary's employees — that is exactly the hierarchy defect fixed in Phase 3.
    const cached = preResolved && preResolved.orgID === letterOrgID ? preResolved : null;
    const letterType = cached?.letterType || await resolveScopedLetterType(letterOrgID, letterTypeID);
    if (!letterType) {
        return { ok: false, status: 404, message: 'Letter type not found, or not available to this organisation' };
    }
    if (letterType.active === false) {
        return { ok: false, status: 400, message: `"${letterType.label}" is inactive and cannot be issued` };
    }

    // The type declares who it is FOR, and the request supplies who it is TO. A mismatch is
    // refused rather than rendered: an offer letter issued against an employee prints
    // candidate merge fields that resolve to nothing (a letter of record full of blanks),
    // and an experience letter issued to a candidate is addressed to someone who never
    // worked here.
    if (letterType.subjectType !== subjectRef.kind) {
        return {
            ok: false, status: 400,
            message: letterType.subjectType === 'candidate'
                ? `"${letterType.label}" is issued to a CANDIDATE — send a jobApplicationID (or candidateID) rather than an employeeID.`
                : `"${letterType.label}" is issued to an EMPLOYEE — send an employeeID.`,
        };
    }

    // Prompt answers — the blank-salary class of bug (utils/letterPrompts.js).
    const { errors, values, ignored } = validatePromptValues(letterType.promptFields, promptValues);
    if (errors.length) {
        return { ok: false, status: 400, message: `Please complete the letter details: ${errors.join('; ')}`, errors };
    }

    // Shape is proven; existence and org scope are not (letterPrompts.js is DB-free).
    const refErrors = await validateEmployeeAnswers(
        letterType.promptFields, values, letterOrgID, subjectRef.subject.employeeID);
    if (refErrors.length) {
        return { ok: false, status: 400, message: `Please complete the letter details: ${refErrors.join('; ')}`, errors: refErrors };
    }

    // Scoped to the subject org's view. That scope is a superset of what the caller can see
    // for this subject (a subsidiary inherits from its parent), so a design the issuer
    // picked from a parent company is still resolvable.
    const design = cached?.design || await resolveDesign(letterOrgID, letterType, templateID);
    if (!design) {
        return { ok: false, status: 400, message: `No published design exists for "${letterType.label}". Create and publish one under Letter Types first.` };
    }

    // ── PRE-FLIGHT RENDER, before allocating a number ──
    // Proves the letter actually resolves (a configured-but-missing letterhead throws here)
    // while consuming nothing. `previewDocument` writes no render-log row, so the real
    // render below is the only one recorded — one letter, one log entry.
    let html = '';
    try {
        const probe = await previewDocument({
            templateID: String(design._id),
            // Exactly one of these is set. For a candidate there is no employeeID at all,
            // which is why `resolveVariables` falls back to the passed orgID for the
            // company block — so orgID below is not optional on that path.
            employeeID: subjectRef.subject.employeeID || null,
            candidateID: subjectRef.subject.candidateID || null,
            jobApplicationID: subjectRef.subject.jobApplicationID || null,
            orgID: letterOrgID,
            hrID: req.HRid || null,
            includeLetter: true,
            letterTypeID,
            brandProfileID: brandProfileID || design.brandProfileID || null,
            promptValues: values,
            referenceNumber: '',
        });
        if (probe.errors?.length) throw new Error(probe.errors.join('; '));
        html = probe.html;
    } catch (renderError) {
        return { ok: false, status: 422, message: `The letter could not be rendered: ${renderError.message}` };
    }

    // ── Awaiting approval: no number, no issue date ──
    if (letterType.policy?.requiresApproval === true) {
        // Resolved and frozen HERE, not at approve time — see resolveAssignedApprover.
        // Scoped against the LETTER'S org (the subject's employer), not the caller's: an
        // inherited letter type is issued by many orgs in a group, and each of them needs
        // an approver who can actually act on their own letters.
        const routing = await resolveAssignedApprover(letterType, letterOrgID);
        const pending = await IssuedLetter.create({
            letterTypeID,
            letterTypeKey: letterType.key,
            letterTypeLabel: letterType.label,
            templateID: design._id,
            templateVersionNumber: design.version,
            brandProfileID: brandProfileID || design.brandProfileID || null,
            organizationID: letterOrgID,
            subject: subjectRef.subject,
            promptValues: values,
            renderedHtml: html,
            status: 'pending_approval',
            approval: { required: true, ...(routing || {}) },
            acknowledgement: { required: letterType.policy?.requiresAcknowledgement === true },
            batchID,
            triggerEvent,
            triggerSourceID,
            issuedBy: req.HRid || req.AdminId || null,
            issuedByRole: req.Role || '',
        });

        logAction(req, 'CREATE', 'IssuedLetter', pending._id, 'IssuedLetter', null, pending.toObject(),
            `Letter raised for approval: ${letterType.label} → ${pending.subject.snapshotName}`
            + (routing ? ` (routed to ${routing.assignedApproverName || routing.assignedApproverID})` : ''));

        // Non-fatal: the letter is already raised, and failing here would make a
        // successful raise look failed and invite a duplicate.
        await notifyApproverAssigned({ letter: pending })
            .catch(e => console.error(`[Letter] Approver notification failed for ${pending._id}:`, e.message));

        return {
            ok: true, pending: true, letter: pending, ignored,
            message: routing
                ? `"${letterType.label}" has been sent to ${routing.assignedApproverName || 'the assigned approver'} for approval. It gets its reference number once approved.`
                : `"${letterType.label}" has been sent for approval. It gets its reference number once approved.`,
        };
    }

    const issued = await issueNow({
        req, letterType, design, orgID: letterOrgID,
        subject: subjectRef.subject,
        values, html, brandProfileID, batchID,
        triggerEvent, triggerSourceID,
    });

    // The direct-issue path (no approval required — the default policy) used to write NO
    // audit entry at all: only the pending-approval branch above logged. Runs inside a bulk
    // loop too (issueOneLetter is called once per subject there), so this also gives each
    // bulk-issued letter its own row alongside the batch's existing summary log.
    logAction(req, 'CREATE', 'IssuedLetter', issued._id, 'IssuedLetter', null, issued.toObject(),
        `Letter issued: ${letterType.label} → ${issued.subject?.snapshotName} (${issued.referenceNumber || 'unnumbered'})`);

    // The ATS keeps its own view of the offer. Writing back is what makes the letter
    // visible on the candidate's offer page instead of only in HR's letter history.
    // Non-fatal: the letter IS issued and numbered at this point, so failing the request
    // would report a successful issuance as a failure and invite a retry that burns a
    // second reference number.
    if (subjectRef.kind === 'candidate' && subjectRef.subject.jobApplicationID) {
        await linkOfferLetterToApplication(subjectRef.subject.jobApplicationID, issued)
            .catch(e => console.error(`[Letter] Offer write-back failed for ${issued._id}:`, e.message));
    }

    // Non-fatal by contract — `materializeLetterOnServer` swallows its own errors. The
    // letter is ALREADY legally issued and numbered; a rendering failure must leave it in
    // the Pending tray, never turn a successful issuance into an error the operator would
    // retry (burning a second reference number).
    if (autoMaterialize) await materializeLetterOnServer(issued, req);

    return {
        ok: true, letter: issued, ignored,
        message: `"${letterType.label}" issued as ${issued.referenceNumber || '(unnumbered)'}`,
    };
};

// ─── POST /api/v1/letter/issue ────────────────────────────────────────────────

export const HandleIssueLetter = async (req, res) => {
    try {
        // Fields are named explicitly, never spread from the body. `preResolved` bypasses
        // letter-type scope resolution by design (bulk resolves it once, server-side), so
        // spreading the request would let a client hand itself another tenant's letter
        // type and numbering series.
        const { letterTypeID, templateID, brandProfileID, employeeID, jobApplicationID, candidateID, promptValues } = req.body;
        const result = await issueOneLetter({
            req, letterTypeID, templateID, brandProfileID,
            employeeID, jobApplicationID, candidateID, promptValues,
        });

        if (!result.ok) {
            return res.status(result.status || 400).json({
                success: false,
                message: result.message,
                ...(result.errors ? { details: { errors: result.errors } } : {}),
            });
        }

        return res.status(200).json({
            success: true,
            message: result.message,
            data: result.letter,
            warnings: result.ignored?.length ? { ignoredPromptFields: result.ignored } : undefined,
            type: result.pending ? 'LetterPendingApproval' : 'LetterIssued',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── POST /api/v1/letter/ctc-preview ──────────────────────────────────────────

/**
 * Price a set of typed component amounts: gross, employer cost, CTC, and the statutory
 * deductions the org actually has switched on.
 *
 * This is what makes the annexure form live — HR types Basic and HRA, and the annual CTC,
 * the employer contributions and the TDS/PF/ESI/PT lines appear without anyone computing
 * them by hand. It is READ-ONLY: nothing is issued, nothing is numbered, no letter exists
 * yet. Sitting on LETTER_ISSUE (rather than PAYROLL_VIEW) is deliberate — it prices a draft
 * letter, and its inputs come from the person filling that letter in.
 *
 * The org is taken from the SUBJECT when one is supplied, for the same reason issuance does:
 * the letter belongs to the employee's employer, and PF/ESI/PT/TDS differ per org.
 */
/**
 * GET /letter/employee-salary-structure?employeeID= — what this employee is paid TODAY,
 * shaped exactly like the amounts the issue form collects.
 *
 * An increment letter asks for two structures, and one of them is not a question: the
 * PREVIOUS package is a fact the system already holds. Making someone retype it per
 * employee is both wasted work and a way to state a previous salary that never existed —
 * and the whole letter is a comparison against that number.
 *
 * Same authority as issuing: whoever may put this structure ON a letter may read it.
 */
// Shared by the single and batch salary-structure lookups below, so "what counts as this
// employee's current structure" is answered in exactly one place.
const currentComponentsFromSalary = (salaryDoc) => (salaryDoc?.salarySets || [])
    .filter(s => s?.set && Number(s.amount) > 0)
    .map(s => ({ salarySetId: String(s.set), monthly: Number(s.amount) }));

export const HandleEmployeeSalaryStructure = async (req, res) => {
    try {
        const { employeeID } = req.query;
        if (!employeeID || !mongoose.Types.ObjectId.isValid(employeeID)) {
            return bad(res, 'A valid employeeID is required');
        }
        const emp = await Employee.findById(employeeID).select('organizationID').lean();
        if (!emp) return res.status(404).json({ success: false, message: 'Employee not found' });
        if (!(await guardOrgScope(req, res, emp.organizationID))) return;

        const { Salary } = await import('../models/Salary.model.js');
        const current = await Salary.findOne({ employee: employeeID })
            .sort({ year: -1, month: -1 })
            .select('salarySets year month')
            .lean();

        const components = currentComponentsFromSalary(current);

        return res.status(200).json({
            success: true,
            message: components.length ? 'Current salary structure' : 'No salary structure on record for this employee',
            data: { components, asOf: current ? { year: current.year, month: current.month } : null },
            type: 'EmployeeSalaryStructure',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

/**
 * The SAME lookup as above, for many employees in one request — built for the Bulk Issue
 * hike grid, which otherwise fires one request per selected employee (53 on a real
 * BiggPocket round). A missing/out-of-scope employee is reported IN ITS OWN ROW rather
 * than failing the request — this is a read, and one bad id must not block pricing the
 * other 52 (same "report per row, never fail the whole batch" rule as Release/Bulk Issue).
 */
export const HandleBatchEmployeeSalaryStructure = async (req, res) => {
    try {
        const raw = req.query.employeeIDs;
        const ids = [...new Set(
            (Array.isArray(raw) ? raw : String(raw || '').split(','))
                .map(s => String(s).trim())
                .filter(id => mongoose.Types.ObjectId.isValid(id)),
        )];
        if (!ids.length) return bad(res, 'At least one valid employeeID is required');
        if (ids.length > BULK_MAX_SUBJECTS) {
            return bad(res, `A single request is limited to ${BULK_MAX_SUBJECTS} employees — send larger runs in chunks.`);
        }

        const employees = await Employee.find({ _id: { $in: ids } }).select('organizationID').lean();
        const byId = new Map(employees.map(e => [String(e._id), e]));

        const { Salary } = await import('../models/Salary.model.js');
        const result = {};
        for (const id of ids) {
            const emp = byId.get(id);
            if (!emp) { result[id] = { error: 'Employee not found' }; continue; }
            // `isOrgInScope`, not `guardOrgScope` — the res-writing wrapper would end the
            // whole batch on the first out-of-scope employee instead of reporting that one.
            if (!(await isOrgInScope(req, emp.organizationID))) {
                result[id] = { error: 'Outside your organisation scope' };
                continue;
            }
            const current = await Salary.findOne({ employee: id })
                .sort({ year: -1, month: -1 })
                .select('salarySets year month')
                .lean();
            result[id] = {
                components: currentComponentsFromSalary(current),
                asOf: current ? { year: current.year, month: current.month } : null,
            };
        }

        return res.status(200).json({
            success: true,
            message: 'Current salary structures',
            data: result,
            type: 'EmployeeSalaryStructureBatch',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

export const HandleCtcPreview = async (req, res) => {
    try {
        const { components = [], employeeID = null, organizationID = null } = req.body;

        let orgID = organizationID;
        if (employeeID && mongoose.Types.ObjectId.isValid(employeeID)) {
            const emp = await Employee.findById(employeeID).select('organizationID').lean();
            if (!emp) return res.status(404).json({ success: false, message: 'Employee not found' });
            orgID = emp.organizationID;
        }
        if (!orgID || !mongoose.Types.ObjectId.isValid(orgID)) {
            return bad(res, 'Choose an employee or an organisation first — statutory deductions differ per company.');
        }
        if (!(await guardOrgScope(req, res, orgID))) return;

        const result = await breakupFromComponents({ organizationID: orgID, components });

        // A break-up that cannot be priced is a 200 with ok:false, not an error: the form
        // is being typed into and "nothing entered yet" is the normal state, not a failure.
        return res.status(200).json({
            success: true,
            message: result.ok ? 'Break-up computed' : result.reason,
            data: result,
            type: 'LetterCtcPreview',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

/**
 * Apply a hike (%, ₹, on gross or on CTC) to a structure someone is typing into a
 * salaryComponents field — read-only, nothing is issued or numbered. See
 * `applyHikeToComponents` (CtcBreakup.service.js) for why the base and the rounding
 * remainder are both real decisions and Docs/LETTERS_HOW_IT_WORKS.md §3c for why.
 *
 * Org resolution mirrors HandleCtcPreview exactly on purpose — same "employee, or an
 * explicit org for someone with no salary master yet" shape, same scope guard.
 */
export const HandleApplyHike = async (req, res) => {
    try {
        const {
            currentComponents = [], value, unit = '%', base = 'gross',
            distribution = 'proportional', balancingComponentId = null,
            // Earnings to hold fixed regardless of distribution — e.g. statutory-capped
            // allowances (Children Education/Hostel Allowance) that must not move just
            // because the rest of the package did. See applyHikeToComponents.
            excludeComponentIds = [],
            employeeID = null, organizationID = null,
        } = req.body;

        let orgID = organizationID;
        if (employeeID && mongoose.Types.ObjectId.isValid(employeeID)) {
            const emp = await Employee.findById(employeeID).select('organizationID').lean();
            if (!emp) return res.status(404).json({ success: false, message: 'Employee not found' });
            orgID = emp.organizationID;
        }
        if (!orgID || !mongoose.Types.ObjectId.isValid(orgID)) {
            return bad(res, 'Choose an employee or an organisation first — statutory deductions differ per company.');
        }
        if (!(await guardOrgScope(req, res, orgID))) return;

        const result = await applyHikeToComponents({
            organizationID: orgID, currentComponents, value, unit, base, distribution, balancingComponentId,
            excludeComponentIds,
        });

        // Same "200 with ok:false" convention as HandleCtcPreview — a hike that cannot be
        // priced yet (nothing typed, no components loaded) is the normal mid-edit state.
        return res.status(200).json({
            success: true,
            message: result.ok ? 'Hike applied' : result.reason,
            data: result,
            type: 'LetterApplyHike',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

/**
 * Which design WILL actually be used if this letter type is issued for this employee/org
 * right now — i.e. `resolveDesign`, the exact function `HandleIssueLetter`/
 * `HandleBulkIssueLetters` call, exposed read-only for a caller that needs to preview it.
 *
 * Built because the Issue screen used to fetch `GET /template/all?letterTypeID=...` and
 * take the first result — which answers "a design bound to this exact letterTypeID",
 * NOT "the design issuance will pick". The two differ the moment a child org clones its
 * own letter type from the group's: `resolveDesign` matches by the type's KEY across every
 * type in scope sharing it (own clone + the ancestor it was cloned from) and ranks by
 * precedence; a flat list-and-take-first does neither, so the day a child customises its
 * own design, Preview and Issue could show two different letters. See
 * Docs/LETTERS_HOW_IT_WORKS.md §3c gap 5.
 */
export const HandleResolveDesign = async (req, res) => {
    try {
        const { letterTypeID, employeeID = null, organizationID = null } = req.query;
        if (!letterTypeID || !mongoose.Types.ObjectId.isValid(letterTypeID)) {
            return bad(res, 'A valid letterTypeID is required');
        }

        let orgID = organizationID;
        if (employeeID && mongoose.Types.ObjectId.isValid(employeeID)) {
            const emp = await Employee.findById(employeeID).select('organizationID').lean();
            if (!emp) return res.status(404).json({ success: false, message: 'Employee not found' });
            orgID = emp.organizationID;
        }
        if (!orgID || !mongoose.Types.ObjectId.isValid(orgID)) {
            return bad(res, 'Choose an employee or an organisation first.');
        }
        if (!(await guardOrgScope(req, res, orgID))) return;

        const letterType = await resolveScopedLetterType(orgID, letterTypeID);
        if (!letterType) {
            return res.status(404).json({ success: false, message: 'Letter type not found, or not available to this organisation' });
        }

        const design = await resolveDesign(orgID, letterType, null);
        if (!design) {
            return res.status(404).json({
                success: false,
                message: `No published design exists for "${letterType.label}". Create and publish one under Letter Types first.`,
            });
        }

        return res.status(200).json({
            success: true,
            message: 'Design resolved',
            data: { templateID: design._id, blocks: design.blocks, bodyHtml: design.bodyHtml, name: design.name },
            type: 'LetterResolveDesign',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── POST /api/v1/letter/issue-bulk ───────────────────────────────────────────

/**
 * Per-REQUEST cap, not per-batch.
 *
 * Each subject costs a pre-flight render plus a canonical render, both of which hit the DB
 * several times and compile Handlebars — call it ~0.5–1s each. At 200 that is a 100–200s
 * request against Azure App Service's ~230s idle timeout: it would sometimes work, and when
 * it did not the client would have no idea which letters had already been issued and
 * numbered. "Sometimes silently half-done" is the worst possible failure mode for a
 * numbered legal series.
 *
 * So the CLIENT chunks a large run into several requests and passes the same `batchID`
 * back, which also gives it real progress to show. A batch can therefore be any size; a
 * single request stays short.
 */
const BULK_MAX_SUBJECTS = 25;

/**
 * Issue one letter type to many subjects in a single run.
 *
 * DESIGN — three things this deliberately does NOT do:
 *
 *  1. **It does not stop at the first failure.** One employee with no salary record must
 *     not prevent the other 49 letters. Every subject gets its own result row, and the
 *     response reports issued/failed counts honestly rather than a single success flag.
 *
 *  2. **It does not run subjects in parallel.** Reference numbers come from an atomic
 *     per-org counter, and issuing sequentially keeps a batch's numbers contiguous and in
 *     the order the operator chose. Fifty letters is a background-tab wait, not a reason
 *     to make an auditable series arrive shuffled.
 *
 *  3. **It does not rasterize anything.** Every letter is fully issued — numbered, HTML
 *     stored, filed — with no browser in the path (plan §6). The PDFs materialize from the
 *     Pending Letters tray afterwards. This is the whole reason bulk is possible at all.
 *
 * Per-subject overrides exist because the shared answers are shared and the money is not:
 * everyone in a batch gets the same effective date and the same clauses, but each gets
 * their own CTC. `overrides[subjectId]` is merged OVER the shared `promptValues`.
 */
export const HandleBulkIssueLetters = async (req, res) => {
    try {
        const {
            letterTypeID, templateID = null, brandProfileID = null,
            employeeIDs = [], jobApplicationIDs = [],
            promptValues = {}, overrides = {},
        } = req.body;

        if (!letterTypeID || !mongoose.Types.ObjectId.isValid(letterTypeID)) {
            return bad(res, 'A valid letterTypeID is required');
        }
        const empIds = Array.isArray(employeeIDs) ? employeeIDs.filter(Boolean) : [];
        const appIds = Array.isArray(jobApplicationIDs) ? jobApplicationIDs.filter(Boolean) : [];
        const subjects = [
            ...empIds.map(id => ({ employeeID: id })),
            ...appIds.map(id => ({ jobApplicationID: id })),
        ];
        if (!subjects.length) return bad(res, 'Select at least one recipient');
        if (subjects.length > BULK_MAX_SUBJECTS) {
            return bad(res, `A single bulk request is limited to ${BULK_MAX_SUBJECTS} recipients — send larger runs in chunks, passing the same batchID.`);
        }
        // An id appearing twice would issue TWO numbered copies of the same letter to the
        // same person, which is a defect in a legal series, not a convenience.
        const seen = new Set();
        for (const s of subjects) {
            const id = String(s.employeeID || s.jobApplicationID);
            if (seen.has(id)) return bad(res, 'The same recipient appears more than once in this batch');
            seen.add(id);
        }
        if (overrides && (typeof overrides !== 'object' || Array.isArray(overrides))) {
            return bad(res, 'overrides must be an object keyed by recipient id');
        }

        // ── Is this type allowed to be bulk-issued at all? ──
        // Resolved against the FIRST subject's org, because the letter belongs to the
        // subject's org, not the caller's — the same rule as single issue. Per-subject
        // resolution still happens inside `issueOneLetter`, so a mixed-org batch stays
        // correct; this is the up-front "is this even a bulk-able letter" check, and it
        // fails the whole request rather than producing 50 identical error rows.
        const firstSubject = await resolveLetterSubject(subjects[0]);
        if (firstSubject.error) return bad(res, firstSubject.error);
        if (firstSubject.notFound) return res.status(404).json({ success: false, message: firstSubject.notFound });
        if (!(await guardOrgScope(req, res, firstSubject.organizationID))) return;

        const firstOrgID = String(firstSubject.organizationID);
        const letterType = await resolveScopedLetterType(firstOrgID, letterTypeID);
        if (!letterType) {
            return res.status(404).json({ success: false, message: 'Letter type not found, or not available to this organisation' });
        }
        // Opt-IN, matching the model default (`allowBulk: false`). A letter that is
        // individually negotiated — an offer, a warning, a termination — should not be
        // mass-issuable just because nobody thought to turn the flag off.
        if (letterType.policy?.allowBulk !== true) {
            return bad(res, `"${letterType.label}" is not configured for bulk issuance. Turn on "Allow bulk" for this letter type first.`);
        }
        const design = await resolveDesign(firstOrgID, letterType, templateID);
        if (!design) {
            return bad(res, `No published design exists for "${letterType.label}". Create and publish one under Letter Types first.`);
        }
        // Reused ONLY for subjects in this same org (checked inside issueOneLetter).
        const preResolved = { orgID: firstOrgID, letterType, design };

        // Continuing an existing run, or starting one. `batchID` is a GROUPING LABEL, not a
        // security boundary — every letter is still scope-checked individually — so
        // accepting one from the client costs nothing and is what lets a chunked run show
        // up as a single batch in history.
        const batchID = (req.body.batchID && mongoose.Types.ObjectId.isValid(req.body.batchID))
            ? new mongoose.Types.ObjectId(req.body.batchID)
            : new mongoose.Types.ObjectId();
        const results = [];

        for (const subject of subjects) {
            const subjectId = String(subject.employeeID || subject.jobApplicationID);
            // Per-subject answers win over the shared ones — that is what the override
            // column on the bulk screen is for.
            const perSubject = overrides[subjectId];
            const merged = (perSubject && typeof perSubject === 'object' && !Array.isArray(perSubject))
                ? { ...promptValues, ...perSubject }
                : promptValues;

            try {
                const r = await issueOneLetter({
                    req, letterTypeID, templateID, brandProfileID,
                    ...subject, promptValues: merged, batchID, preResolved,
                    // See the flag's own comment: 25 blob writes would add seconds to a
                    // request whose entire design is to stay short. The batch is
                    // materialized in one follow-up call to /materialize-pending.
                    autoMaterialize: false,
                });
                results.push({
                    subjectId,
                    ok: r.ok,
                    name: r.letter?.subject?.snapshotName || '',
                    referenceNumber: r.letter?.referenceNumber || '',
                    status: r.letter?.status || '',
                    letterID: r.letter?._id || null,
                    message: r.message,
                });
            } catch (error) {
                // A thrown error is one subject's problem. Recording it and carrying on is
                // the entire point of a batch report.
                results.push({ subjectId, ok: false, message: error.message });
            }
        }

        const issued = results.filter(r => r.ok);
        const failed = results.filter(r => !r.ok);

        logAction(req, 'CREATE', 'IssuedLetter', batchID, 'IssuedLetter', null,
            { batchID, letterTypeID, issued: issued.length, failed: failed.length },
            `Bulk letter run: ${letterType.label} — ${issued.length} issued, ${failed.length} failed`);

        // 200 even with failures: the batch RAN, and the report is the result. A non-2xx
        // would make the client discard a report that says which 47 of 50 succeeded.
        return res.status(200).json({
            success: true,
            message: failed.length
                ? `${issued.length} of ${results.length} letters issued — ${failed.length} failed.`
                : `${issued.length} letters issued.`,
            data: { batchID, results, issuedCount: issued.length, failedCount: failed.length },
            type: 'LettersBulkIssued',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

/**
 * Allocate the number, stamp it into the canonical HTML, and persist.
 *
 * Shared by direct issue and by approval, so the two paths cannot drift on what "issued"
 * means. Uses a document write (`create`), never `updateOne` — the subject rule on
 * IssuedLetter is a path validator, and path validators do NOT run on query-level writes,
 * so a query write could persist a letter with no subject.
 */
const issueNow = async ({
    req, letterType, design, orgID, subject,
    values, html, brandProfileID, existing = null, batchID = null,
    triggerEvent = '', triggerSourceID = null,
}) => {
    const org = await Organization.findById(orgID).select('shortName letterConfig').lean();
    const fallbackPrefix = org?.letterConfig?.referencePrefix || org?.shortName || '';

    const { referenceNumber } = await allocateReferenceNumber({
        organizationID: orgID,
        letterType,
        fallbackPrefix,
    });

    // The canonical render — the letter of record — happens HERE, once, with the
    // reference number in context, so a design printing {{reference_number}} carries the
    // real number. This is also the only call that writes a GeneratedDocument log row.
    const rendered = await generateDocument({
        templateID: String(design._id),
        // Same subject triple as the pre-flight render — the canonical letter must resolve
        // from exactly the same inputs, or the letter of record differs from what was
        // approved/previewed.
        employeeID: subject.employeeID || null,
        candidateID: subject.candidateID || null,
        jobApplicationID: subject.jobApplicationID || null,
        orgID,
        hrID: req.HRid || null,
        outputFormat: 'pdf',
        module: letterType.module || 'lifecycle',
        includeLetter: true,
        letterTypeID: letterType._id,
        brandProfileID: brandProfileID || design.brandProfileID || null,
        promptValues: values,
        referenceNumber,
    });
    // Fall back to the pre-flight HTML rather than storing nothing: the number is already
    // allocated at this point, so an empty letter of record would be the worse outcome.
    const finalHtml = rendered?.html || html;
    const generatedDocumentID = rendered?.document?._id || null;

    if (existing) {
        existing.referenceNumber = referenceNumber;
        existing.renderedHtml = finalHtml;
        existing.status = 'issued';
        existing.issuedAt = new Date();
        // A re-issue is a fresh giving of the document, so the hold is re-applied from the
        // policy as it stands now — otherwise a letter re-issued after the policy was turned
        // on would go straight to the employee unsigned.
        existing.release = {
            heldFromSubject: letterType.policy?.holdForRelease === true,
            releasedAt: null, releasedBy: null, releasedByName: '',
        };
        if (generatedDocumentID) existing.sourceReferenceID = String(generatedDocumentID);
        await existing.save();
        await announce(existing, letterType);
        return existing;
    }

    const created = await IssuedLetter.create({
        letterTypeID: letterType._id,
        letterTypeKey: letterType.key,
        letterTypeLabel: letterType.label,
        templateID: design._id,
        templateVersionNumber: design.version,
        brandProfileID: brandProfileID || design.brandProfileID || null,
        organizationID: orgID,
        subject,
        promptValues: values,
        referenceNumber,
        renderedHtml: finalHtml,
        status: 'issued',
        issuedAt: new Date(),
        batchID,
        triggerEvent,
        triggerSourceID,
        approval: { required: false },
        acknowledgement: { required: letterType.policy?.requiresAcknowledgement === true },
        // Snapshotted, never re-read: editing the policy later must not retroactively hide
        // letters already given out, nor publish a stack of unsigned ones. See
        // IssuedLetter.model.js `releaseSchema`.
        release: { heldFromSubject: letterType.policy?.holdForRelease === true },
        issuedBy: req.HRid || req.AdminId || null,
        issuedByRole: req.Role || '',
        sourceReferenceID: generatedDocumentID ? String(generatedDocumentID) : null,
    });

    await announce(created, letterType);
    return created;
};

/**
 * Tell the subject, from the ONE place both issue paths pass through.
 *
 * Direct issue and approve-then-issue both end in `issueNow`, so putting the announcement
 * here is what stops an approved letter from silently skipping the email that a directly
 * issued one sends. Non-fatal for the reason stated all over this module: the letter is
 * already numbered and stored, and failing the request would invite a retry that burns a
 * second reference number.
 */
const announce = async (letter, letterType) => {
    await notifyLetterIssued({ letter, letterType })
        .catch(e => console.error(`[Letter] Delivery failed for ${letter._id}:`, e.message));
};

// ─── PATCH /api/v1/letter/:letterID/approve ───────────────────────────────────

export const HandleApproveLetter = async (req, res) => {
    try {
        const letter = await IssuedLetter.findById(req.params.letterID);
        if (!letter) return res.status(404).json({ success: false, message: 'Letter not found' });
        if (!(await guardOrgScope(req, res, letter.organizationID))) return;

        if (letter.status !== 'pending_approval') {
            return bad(res, `This letter is "${letter.status}" — only a letter awaiting approval can be approved.`);
        }

        // Holding LETTER_APPROVE gets you to this route; being the NAMED approver is what
        // lets you action a letter that was routed to a specific person.
        const denial = approverDenial(letter, req);
        if (denial) return res.status(403).json({ success: false, message: denial });

        const letterType = await LetterType.findById(letter.letterTypeID).lean();
        const design = await Template.findById(letter.templateID).lean();
        if (!letterType || !design) {
            return bad(res, 'The letter type or its design no longer exists — this letter cannot be issued.');
        }

        letter.approval = {
            ...(letter.approval?.toObject?.() || letter.approval || {}),
            required: true,
            approvedBy: actingUserID(req),
            // Resolved, not left blank: "approved by <nothing>" on the audit trail of a
            // legal document is the same defect as HandleApproveAppraisal's hardcoded "".
            approvedByName: await resolveActorName(req),
            approvedByRole: req.Role || '',
            approvedAt: new Date(),
        };

        const issued = await issueNow({
            req, letterType, design,
            orgID: letter.organizationID,
            // The subject was snapshotted when the letter was raised; re-reading it here
            // would let a rename between raising and approving change who the approved
            // letter is addressed to. `existing` means `subject` is only used to pick the
            // render inputs, never re-persisted.
            subject: letter.subject?.toObject?.() || letter.subject || {},
            values: letter.promptValues || {},
            html: letter.renderedHtml,
            brandProfileID: letter.brandProfileID,
            existing: letter,
        });

        // Same write-back as the direct-issue path: an offer letter that needed approval
        // must still reach the candidate's offer page once it is approved.
        if (issued.subject?.kind === 'candidate' && issued.subject.jobApplicationID) {
            await linkOfferLetterToApplication(issued.subject.jobApplicationID, issued)
                .catch(e => console.error(`[Letter] Offer write-back failed for ${issued._id}:`, e.message));
        }

        // An approved letter only becomes a real document at THIS moment — the reference
        // number is allocated here, not when it was raised — so this is where its PDF
        // belongs. Non-fatal, exactly as on the direct-issue path.
        await materializeLetterOnServer(issued, req);

        logAction(req, 'UPDATE', 'IssuedLetter', letter._id, 'IssuedLetter', null, issued.toObject(),
            `Letter approved and issued: ${issued.referenceNumber}`);

        return res.status(200).json({
            success: true,
            message: `Approved and issued as ${issued.referenceNumber || '(unnumbered)'}`,
            data: issued,
            type: 'LetterApproved',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── PATCH /api/v1/letter/:letterID/reject ────────────────────────────────────

export const HandleRejectLetter = async (req, res) => {
    try {
        const reason = str(req.body.reason).trim();
        if (!reason) return bad(res, 'A reason is required so the requester knows what to change');

        const letter = await IssuedLetter.findById(req.params.letterID);
        if (!letter) return res.status(404).json({ success: false, message: 'Letter not found' });
        if (!(await guardOrgScope(req, res, letter.organizationID))) return;

        if (letter.status !== 'pending_approval') {
            return bad(res, `This letter is "${letter.status}" — only a letter awaiting approval can be rejected.`);
        }

        // Rejecting is the same authority as approving: if the letter was routed to a
        // named person, nobody else gets to kill it either.
        const denial = approverDenial(letter, req);
        if (denial) return res.status(403).json({ success: false, message: denial });

        letter.status = 'cancelled';
        letter.approval.rejectedReason = reason;
        letter.cancelledReason = reason;
        await letter.save();   // document write — keeps the subject validator live

        logAction(req, 'UPDATE', 'IssuedLetter', letter._id, 'IssuedLetter', null, letter.toObject(),
            `Letter rejected: ${letter.letterTypeLabel} — ${reason}`);

        return res.status(200).json({
            success: true,
            message: 'Letter rejected. No reference number was consumed.',
            data: letter,
            type: 'LetterRejected',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── DELETE /api/v1/letter/:letterID ──────────────────────────────────────────

/**
 * A letter with NO reference number (draft / pending_approval / approved / cancelled /
 * failed) was never numbered and never shown to its subject, so removing the row outright
 * is safe. A letter that WAS numbered (issued / materialized / acknowledged) is instead
 * marked 'revoked': deleting it would leave a gap in the reference series and could
 * silently remove a document the subject already downloaded, which is exactly what
 * releaseSchema's comment (IssuedLetter.model.js) calls out as the reason revoke is a
 * different, visible act from delete.
 */
export const HandleDeleteIssuedLetter = async (req, res) => {
    try {
        const letter = await IssuedLetter.findById(req.params.letterID);
        if (!letter) return res.status(404).json({ success: false, message: 'Letter not found' });
        if (!(await guardOrgScope(req, res, letter.organizationID))) return;

        if (letter.status === 'revoked') {
            return bad(res, 'This letter is already revoked.');
        }

        if (!letter.referenceNumber) {
            await IssuedLetter.findByIdAndDelete(letter._id);

            logAction(req, 'DELETE', 'IssuedLetter', letter._id, 'IssuedLetter', letter.toObject(), null,
                `Letter deleted: ${letter.letterTypeLabel}`);

            return res.status(200).json({
                success: true,
                message: 'Letter deleted.',
                data: { _id: letter._id },
                type: 'IssuedLetterDeleted',
            });
        }

        const reason = str(req.body.reason).trim();
        if (!reason) return bad(res, 'A reason is required to revoke an issued letter');

        letter.status = 'revoked';
        letter.revokedAt = new Date();
        letter.revokedBy = actingUserID(req);
        letter.revokedByName = await resolveActorName(req);
        letter.revokedReason = reason;
        await letter.save();

        logAction(req, 'UPDATE', 'IssuedLetter', letter._id, 'IssuedLetter', null, letter.toObject(),
            `Letter revoked: ${letter.letterTypeLabel} — ${reason}`);

        return res.status(200).json({
            success: true,
            message: 'Letter revoked. It is now hidden from the employee and kept for audit history.',
            data: letter,
            type: 'IssuedLetterRevoked',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── GET /api/v1/letter/all ───────────────────────────────────────────────────

export const HandleAllIssuedLetters = async (req, res) => {
    try {
        const { status, letterTypeID, employeeID, search, pendingMaterialization, batchID, assignedToMe } = req.query;

        const query = {};
        const orgID = resolveOrgID(req);

        if (orgID) {
            if (!(await guardOrgScope(req, res, orgID))) return;
            // Scope spans descendants so a parent company sees its subsidiaries' letters,
            // matching every other org-scoped list in this codebase.
            const descendants = await fetchDescendantOrganizationIds(orgID);
            query.organizationID = { $in: [orgID, ...descendants] };
        } else if (!req.AdminId && req.Role !== 'Admin') {
            // An org-scoped caller with no resolvable org has no business seeing letters.
            return bad(res, 'Organization ID is required');
        }
        // A platform Admin carries NO req.ORGID by design — they are cross-tenant. Leaving
        // the org filter off returns every tenant's letters, which is the same rule
        // HandleAllTemplates already applies, and they can narrow it with ?organizationID.

        if (status) query.status = status;
        if (letterTypeID) query.letterTypeID = letterTypeID;
        if (employeeID) query['subject.employeeID'] = employeeID;
        // A bulk run's per-recipient report lived only in the issuing tab's React state, so
        // navigating away lost the record of what happened for 50 people. The batch is
        // persisted on every letter — it just could not be queried.
        //
        // A malformed batchID is REFUSED, not ignored. Dropping the filter would return the
        // whole history under a UI that says "showing one bulk run", which is the silent
        // wrong-answer failure this module keeps having to design against.
        if (batchID !== undefined) {
            if (!mongoose.Types.ObjectId.isValid(batchID)) {
                return bad(res, 'Invalid batchID');
            }
            query.batchID = batchID;
        }
        // "Letters routed to me". Refused rather than ignored when the caller has no
        // resolvable identity — dropping the filter would return the whole history under a
        // UI captioned "waiting for you", which is this module's recurring failure shape.
        if (assignedToMe === 'true') {
            const me = actingUserID(req);
            if (!me) return bad(res, 'Your approver identity could not be resolved, so "assigned to me" cannot be applied.');
            query['approval.assignedApproverID'] = me;
        }
        if (search) {
            query.$or = [
                { referenceNumber: { $regex: search, $options: 'i' } },
                { 'subject.snapshotName': { $regex: search, $options: 'i' } },
            ];
        }
        // The Pending Letters tray. A letter is "issued but not rasterized" — NEVER
        // "not issued". filePath being null is the only thing that means unrasterized.
        if (pendingMaterialization === 'true') {
            query.filePath = null;
            query.status = { $in: ['issued', 'acknowledged'] };
        }

        const letters = await IssuedLetter.find(query)
            .select('-renderedHtml')   // the HTML is large and never needed in a list
            .sort({ createdAt: -1 })
            .limit(500)
            .lean();

        return res.status(200).json({
            success: true,
            message: 'Letters fetched successfully',
            data: letters,
            type: 'AllIssuedLetters',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── POST /api/v1/letter/:letterID/attach ─────────────────────────────────────

/**
 * Materialize an already-issued letter: the browser rasterized it, this stores the PDF.
 *
 * IDEMPOTENT BY DESIGN. The Pending-Letters tray materializes in bulk and users open the
 * same letter twice; a second attach must be a no-op, not a second blob and a second
 * vault row. `filePath` is the idempotency key.
 *
 * Status handling is the subtle part: `issued` moves to `materialized`, but
 * `acknowledged` must NOT be walked backwards — an employee who has already e-signed has
 * a status that outranks "we finally made the PDF".
 *
 * TWO CALLERS, ONE BODY. HR opens a letter from the Letters page; the SUBJECT opens their
 * own from My Letters. Both are "a browser rasterized this letter", and both must produce
 * exactly the same stored PDF and the same vault row — so they share this function and
 * differ only in the access check (`self`). Two copies would eventually diverge on the
 * idempotency rule, and the second copy is what would file a duplicate vault document.
 */
/** The statuses that mean "this letter exists as a legal document and may have a PDF". */
export const MATERIALIZABLE_STATUSES = ['issued', 'materialized', 'acknowledged'];

/**
 * Store a rendered PDF as a letter's file of record — res-free, so every path that produces
 * a PDF shares ONE implementation.
 *
 * Three callers now produce PDF bytes: an HR's browser, the subject's browser, and the
 * server-side renderer at issue time. The blob write, the render-log backfill, the ATS
 * write-back and the vault filing must be identical for all three — a second copy is what
 * would eventually file a duplicate vault row or skip the offer write-back, and neither
 * failure is visible from the outside.
 *
 * Storage is `utils/fileStore.saveFile` → Azure Blob (category `letters`, subpath = owning
 * org), served only through `/api/v1/secure-file`. Unchanged from the upload path.
 *
 * @returns {Promise<{ ref: string, vaultDocumentID: (ObjectId|null), status: string }>}
 */
const persistLetterPdf = async ({ letter, buffer, originalname, req }) => {
    // NAMED FOR THE PERSON AND THE LETTER, because this name is what the recipient sees in
    // their downloads folder — the stored filename is what SecureFile sends back as the
    // `Content-Disposition` filename, which is also the name the browser's own PDF viewer
    // saves under. A reference number is precise and unreadable ("BPFPL-INC-2026-27-0001");
    // "Nitesh_Nagar_Increment_Letter.pdf" is the file someone can find again later.
    // (fileStore's `safeName` maps spaces and punctuation to underscores.)
    //
    // The reference number is kept as the fallback, and it still identifies the letter
    // everywhere it legally matters: on the document, on the register, in the numbering
    // series. Letters issued before this change keep the filePath already stored on them.
    const safeRef = str(letter.referenceNumber).replace(/[^A-Za-z0-9\-_]+/g, '-').replace(/^-+|-+$/g, '');
    const who = str(letter.subject?.snapshotName).trim() || str(letter.subject?.snapshotEmpCode).trim();
    const what = str(letter.letterTypeLabel).trim();
    const readable = [who, what].filter(Boolean).join('_');
    const filename = `${readable || safeRef || `letter-${letter._id}`}.pdf`;

    const { ref, contentType } = await saveFile({
        buffer,
        // UNIQUENESS LIVES IN THE PATH, not the name. Two people can share a name, and the
        // same person is issued the same kind of letter again next year — with the letter's
        // own id as a path segment, a readable filename can never overwrite another letter.
        category: 'letters',
        subpath: `${letter.organizationID}/${letter._id}`,
        originalname: originalname || filename,
        filename,
        contentType: 'application/pdf',
    });

    letter.filePath = ref;
    if (letter.status === 'issued') letter.status = 'materialized';
    await letter.save();   // document write — keeps the subject path validator live

    // Backfill the render log's filePath, which has been null on every row until now.
    if (letter.sourceReferenceID) {
        await GeneratedDocument.updateOne(
            { _id: letter.sourceReferenceID },
            { $set: { filePath: ref } },
        ).catch(() => { /* the log row is an audit convenience, never the source of truth */ });
    }

    // A candidate has no document vault — they are not an employee — so the ATS is
    // where their materialized letter has to land. Same non-fatal reasoning as the
    // vault block below: the PDF is already stored.
    if (letter.subject?.kind === 'candidate' && letter.subject.jobApplicationID) {
        await JobApplication.updateOne(
            { _id: letter.subject.jobApplicationID },
            { $set: { 'offer.offerLetterUrl': ref, 'offer.offerLetterIssuedLetterID': letter._id } },
        ).catch(e => console.error(`[Letter] Offer PDF write-back failed for ${letter._id}:`, e.message));
    }

    // ── Vault copy ──
    // Non-fatal on purpose: the letter IS issued and IS stored at this point. Failing
    // over a vault row would make the caller report a materialization that actually
    // succeeded, and the user would retry into the idempotency branch forever.
    let vaultDocumentID = null;
    const letterType = await LetterType.findById(letter.letterTypeID).select('policy').lean();
    // Gated on the EMPLOYEE ID, not on subject.kind. A candidate offer letter keeps
    // kind 'candidate' for life — that is what it was issued as — but `hireBridge.js`
    // re-points `employeeID` at the new employee when the candidate is hired, and from
    // that moment the letter does belong in their vault.
    if (letterType?.policy?.storeToVault !== false && letter.subject?.employeeID) {
        try {
            const docType = EMPLOYEE_DOCUMENT_TYPES.includes(letterType?.policy?.vaultDocType)
                ? letterType.policy.vaultDocType
                : 'Other';

            const vaultDoc = await EmployeeDocument.create({
                employee: letter.subject.employeeID,
                organizationID: letter.organizationID,
                docType,
                title: `${letter.letterTypeLabel}${letter.referenceNumber ? ` — ${letter.referenceNumber}` : ''}`,
                fileUrl: ref,
                fileName: filename,
                contentType: contentType || 'application/pdf',
                issueDate: letter.issuedAt || new Date(),
                // On the self path the person who caused the rasterization IS the
                // subject, so record them rather than a null "uploaded by nobody".
                // On the server path there is no request at all — see the null below.
                uploadedBy: req ? (req.HRid || req.AdminId || req.EMid || null) : null,
                uploadedByRole: req?.Role || 'System',
                notes: 'Filed automatically when the issued letter was materialized.',
            });
            vaultDocumentID = vaultDoc._id;
            letter.delivery.vaultDocumentID = vaultDocumentID;
            await letter.save();
        } catch (vaultError) {
            console.error(`[Letter] Vault filing failed for ${letter._id}:`, vaultError.message);
        }
    }

    return { ref, vaultDocumentID, status: letter.status };
};

/**
 * Render and store a letter's PDF **on the server**, with no browser involved.
 *
 * NON-FATAL BY CONTRACT, exactly like the lifecycle triggers: the letter is already legally
 * issued (plan §6 — "HTML is canonical, the PDF is a materialization"), so a rendering
 * failure must never fail the issuance that produced it. It falls back to the Pending tray.
 *
 * @returns {Promise<{ ok: boolean, ref?: string, reason?: string, skipped?: boolean }>}
 */
export const materializeLetterOnServer = async (letter, req = null) => {
    try {
        if (!letter) return { ok: false, reason: 'No letter' };
        if (letter.filePath) return { ok: true, ref: letter.filePath, skipped: true };
        if (!MATERIALIZABLE_STATUSES.includes(letter.status)) {
            return { ok: false, skipped: true, reason: `status "${letter.status}" is not materializable` };
        }
        if (!letter.renderedHtml) return { ok: false, reason: 'the letter has no stored content to render' };

        const { renderToPdf } = await import('../services/PdfRenderer.service.js');
        const buffer = await renderToPdf({
            html: letter.renderedHtml,
            title: letter.referenceNumber || letter.letterTypeLabel || 'Letter',
        });
        // `null` means the deployment has deliberately delegated rendering to the client.
        if (!buffer) return { ok: false, skipped: true, reason: 'client-side rendering is configured' };

        const { ref, vaultDocumentID } = await persistLetterPdf({ letter, buffer, req });
        return { ok: true, ref, vaultDocumentID };
    } catch (e) {
        console.error(`[Letter] Server-side materialization failed for ${letter?._id}:`, e.message);
        return { ok: false, reason: e.message };
    }
};

const attachPdfCore = async (req, res, { self = false } = {}) => {
    try {
        if (!req.file) return bad(res, 'No PDF was uploaded');

        const letter = await IssuedLetter.findById(req.params.letterID);
        if (!letter) return res.status(404).json({ success: false, message: 'Letter not found' });
        if (self) {
            // The subject's own copy. Not guardOrgScope: an employee has no org scope of
            // their own, and "my letter" is a stricter test than "in my org" anyway.
            if (!req.EMid || String(letter.subject?.employeeID || '') !== String(req.EMid)) {
                return res.status(403).json({ success: false, message: 'This letter was not issued to you.' });
            }
        } else if (!(await guardOrgScope(req, res, letter.organizationID))) return;

        // Only a letter that actually exists as a legal document may be materialized. A
        // draft or a rejected letter has no business acquiring a stored PDF.
        if (!MATERIALIZABLE_STATUSES.includes(letter.status)) {
            return bad(res, `A letter with status "${letter.status}" cannot be materialized — only an issued letter has a PDF to store.`);
        }

        if (letter.filePath) {
            // Already materialized. Report success: the caller's goal ("this letter has a
            // stored PDF") is satisfied, and returning an error would make the bulk tray
            // look like it failed.
            return res.status(200).json({
                success: true,
                message: 'This letter was already materialized',
                data: { filePath: letter.filePath, alreadyMaterialized: true },
                type: 'LetterAlreadyMaterialized',
            });
        }

        const { ref, vaultDocumentID } = await persistLetterPdf({
            letter,
            buffer: req.file.buffer,
            originalname: req.file.originalname,
            req,
        });

        logAction(req, 'UPDATE', 'IssuedLetter', letter._id, 'IssuedLetter', null, letter.toObject(),
            `Letter PDF stored: ${letter.referenceNumber || letter._id}`);

        return res.status(200).json({
            success: true,
            message: 'Letter PDF stored successfully',
            data: { filePath: ref, vaultDocumentID, status: letter.status },
            type: 'LetterMaterialized',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

export const HandleAttachLetterPdf = (req, res) => attachPdfCore(req, res, { self: false });
/** POST /api/v1/letter/my/:letterID/attach — the subject rasterized their own letter. */
export const HandleAttachMyLetterPdf = (req, res) => attachPdfCore(req, res, { self: true });

// ─── Server-side materialization (no upload) ──────────────────────────────────

/**
 * POST /api/v1/letter/:letterID/materialize
 *
 * The same outcome as `/attach`, with no file in the request: the server renders the
 * letter's own canonical HTML and stores it. This is what lets a letter issued years ago —
 * or one whose upload kept failing — acquire a PDF without anyone opening it in a browser.
 *
 * Same authority as `/attach` (LETTER_VIEW): storing the PDF of an already-issued letter is
 * not an issuing decision, and the letter's content is fixed — the server is rendering what
 * is already stored, so this cannot alter what the letter says.
 */
/**
 * POST /api/v1/letter/release — hand held letters to their subjects.
 *
 * The last step of issue → print → sign → scan → RELEASE. Until this runs, a letter raised
 * under `holdForRelease` is invisible to the employee in both places it could be seen: their
 * letters list and the stored PDF (utils/letterVisibility.js).
 *
 * TAKES A LIST, because holding exists for letters issued in bulk — an increment round is
 * fifty-three letters signed in one sitting, and releasing them one at a time would make the
 * safe path the tedious one.
 *
 * Reports PER LETTER rather than failing the batch: "already released" and "not held" are
 * normal outcomes when two people work the same tray, and neither should discard the rest.
 *
 * Authority is LETTER_ISSUE — deciding the employee may now have the document is the same
 * decision as giving it to them, and the same people make it.
 */
export const HandleReleaseLetters = async (req, res) => {
    try {
        const ids = Array.isArray(req.body?.letterIDs) ? req.body.letterIDs : [];
        if (!ids.length) return bad(res, 'letterIDs is required');
        if (ids.length > 200) return bad(res, 'Release at most 200 letters per request');

        const valid = ids.filter(id => mongoose.Types.ObjectId.isValid(id));
        const letters = await IssuedLetter.find({ _id: { $in: valid } })
            .select('_id status organizationID release referenceNumber subject.snapshotName');

        const byId = new Map(letters.map(l => [String(l._id), l]));
        // Same resolution approvals use, so the register reads consistently.
        const releasedByName = (await resolveActorName(req)) || str(req.Role) || 'HR';
        const results = [];
        let released = 0;

        for (const id of ids) {
            const letter = byId.get(String(id));
            if (!letter) { results.push({ letterID: id, status: 'failed', reason: 'Letter not found' }); continue; }
            // Scope is checked per letter, not once for the batch: a group Owner can hold ids
            // from several companies, and one out-of-scope id must not release the others.
            if (!(await isOrgInScope(req, letter.organizationID))) {
                results.push({ letterID: id, status: 'failed', reason: 'Outside your organization' });
                continue;
            }
            if (!isHeldFromSubject(letter)) {
                results.push({
                    letterID: id,
                    status: 'skipped',
                    reason: letter.release?.releasedAt ? 'Already released' : 'This letter is not held',
                });
                continue;
            }

            letter.release.releasedAt = new Date();
            letter.release.releasedBy = req.HRid || req.AdminId || null;
            letter.release.releasedByName = releasedByName;
            await letter.save();
            released += 1;
            results.push({
                letterID: id,
                status: 'released',
                referenceNumber: letter.referenceNumber || '',
                name: letter.subject?.snapshotName || '',
            });
        }

        if (released) {
            logAction(req, 'UPDATE', 'IssuedLetter', null, 'IssuedLetter', null,
                { released, letterIDs: results.filter(r => r.status === 'released').map(r => r.letterID) },
                `Released ${released} letter(s) to their recipients`);
        }

        return res.status(200).json({
            success: true,
            message: released
                ? `${released} letter(s) released to their recipients`
                : 'No letters were released',
            data: { released, results },
            type: 'LettersReleased',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

export const HandleMaterializeLetter = async (req, res) => {
    try {
        const letter = await IssuedLetter.findById(req.params.letterID);
        if (!letter) return res.status(404).json({ success: false, message: 'Letter not found' });
        if (!(await guardOrgScope(req, res, letter.organizationID))) return;

        if (!MATERIALIZABLE_STATUSES.includes(letter.status)) {
            return bad(res, `A letter with status "${letter.status}" cannot be materialized — only an issued letter has a PDF to store.`);
        }
        if (letter.filePath) {
            return res.status(200).json({
                success: true,
                message: 'This letter was already materialized',
                data: { filePath: letter.filePath, alreadyMaterialized: true },
                type: 'LetterAlreadyMaterialized',
            });
        }

        const result = await materializeLetterOnServer(letter, req);
        if (!result.ok) {
            // `skipped` means the deployment deliberately renders on the client — that is a
            // configuration answer, not a failure, and the tray should fall back rather than
            // show an error the user cannot act on.
            return res.status(result.skipped ? 409 : 500).json({
                success: false,
                message: result.skipped
                    ? 'This deployment renders letter PDFs in the browser. Open the letter to materialize it.'
                    : `Could not render this letter: ${result.reason}`,
                type: result.skipped ? 'ClientRenderingConfigured' : 'MaterializationFailed',
            });
        }

        logAction(req, 'UPDATE', 'IssuedLetter', letter._id, 'IssuedLetter', null, letter.toObject(),
            `Letter PDF rendered on the server: ${letter.referenceNumber || letter._id}`);

        return res.status(200).json({
            success: true,
            message: 'Letter PDF stored successfully',
            data: { filePath: result.ref, vaultDocumentID: result.vaultDocumentID, status: letter.status },
            type: 'LetterMaterialized',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

/**
 * POST /api/v1/letter/my/:letterID/materialize
 *
 * The subject's own copy, server-rendered. Same reasoning as the HR endpoint, and the same
 * ownership rule as `/my/:letterID/attach`: scoped to `subject.employeeID === req.EMid`,
 * never `guardOrgScope` — an employee has no org scope of their own, and "my letter" is a
 * stricter test than "in my org" anyway.
 *
 * Rarely needed now that letters materialize at issue, but an employee opening an older
 * letter must not be the one whose browser has to rasterize it.
 */
export const HandleMaterializeMyLetter = async (req, res) => {
    try {
        if (!req.EMid) return bad(res, 'This endpoint is for employees only');

        const letter = await IssuedLetter.findOne({
            _id: req.params.letterID,
            'subject.employeeID': req.EMid,
            status: { $in: MATERIALIZABLE_STATUSES },
        });
        if (!letter) return res.status(404).json({ success: false, message: 'Letter not found' });

        if (letter.filePath) {
            return res.status(200).json({
                success: true,
                message: 'This letter was already materialized',
                data: { filePath: letter.filePath, alreadyMaterialized: true },
                type: 'LetterAlreadyMaterialized',
            });
        }

        const result = await materializeLetterOnServer(letter, req);
        if (!result.ok) {
            return res.status(result.skipped ? 409 : 500).json({
                success: false,
                message: result.skipped
                    ? 'This deployment renders letter PDFs in the browser.'
                    : 'The letter could not be rendered.',
                type: result.skipped ? 'ClientRenderingConfigured' : 'MaterializationFailed',
            });
        }

        logAction(req, 'UPDATE', 'IssuedLetter', letter._id, 'IssuedLetter', null, letter.toObject(),
            `Letter PDF rendered on the server (self-service): ${letter.referenceNumber || letter._id}`);

        return res.status(200).json({
            success: true,
            message: 'Letter PDF stored successfully',
            data: { filePath: result.ref, status: letter.status },
            type: 'LetterMaterialized',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

/**
 * POST /api/v1/letter/materialize-pending
 *
 * "Make PDFs for everything that is missing one" as ONE action.
 *
 * The tray could loop the single endpoint, but that is N requests and N progress states for
 * a job the operator thinks of as one — and the browser-rasterizing version of this had to
 * do exactly that. Server-side rendering costs ~30 ms a letter, so a batch is a single short
 * request.
 *
 * Capped, and sequential: the cap keeps the request short (the same reasoning as the 25-per-
 * request bulk-issue cap), and there is nothing to gain from parallel blob writes.
 * Never stops at the first failure — one unrenderable letter must not block the rest — and
 * returns 200 with a per-letter report, so a partial run is reported rather than discarded.
 */
export const HandleMaterializePending = async (req, res) => {
    try {
        const MAX = 50;
        const query = {
            filePath: { $in: [null, ''] },
            status: { $in: MATERIALIZABLE_STATUSES },
            renderedHtml: { $nin: [null, ''] },
        };

        // Identical scoping to HandleAllIssuedLetters — own org + descendants — so this
        // batch can never touch a letter its caller cannot already see. A platform Admin
        // carries no req.ORGID by design and is cross-tenant.
        const orgID = resolveOrgID(req);
        if (orgID) {
            if (!(await guardOrgScope(req, res, orgID))) return;
            const descendants = await fetchDescendantOrganizationIds(orgID);
            query.organizationID = { $in: [orgID, ...descendants] };
        } else if (!req.AdminId && req.Role !== 'Admin') {
            return bad(res, 'Organization context required');
        }

        const pending = await IssuedLetter.find(query).sort({ issuedAt: 1 }).limit(MAX);
        if (!pending.length) {
            return res.status(200).json({
                success: true,
                message: 'Every issued letter already has a stored PDF',
                data: { attempted: 0, succeeded: 0, failed: 0, remaining: 0, results: [] },
                type: 'LetterMaterializeBatch',
            });
        }

        const results = [];
        for (const letter of pending) {
            const r = await materializeLetterOnServer(letter, req);
            results.push({
                letterID: String(letter._id),
                referenceNumber: letter.referenceNumber || null,
                subjectName: letter.subject?.snapshotName || '',
                ok: r.ok,
                reason: r.ok ? undefined : r.reason,
            });
        }

        const succeeded = results.filter(r => r.ok).length;
        const remaining = await IssuedLetter.countDocuments(query);

        logAction(req, 'UPDATE', 'IssuedLetter', null, 'IssuedLetter', null, null,
            `Materialized ${succeeded}/${results.length} pending letter PDFs`);

        return res.status(200).json({
            success: true,
            message: `${succeeded} of ${results.length} letter PDF(s) stored`,
            data: { attempted: results.length, succeeded, failed: results.length - succeeded, remaining, results },
            type: 'LetterMaterializeBatch',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ═══════════════════════════════════════════════════════════════════════════════
//  EMPLOYEE SELF-SERVICE — "My Letters"
//
//  A separate surface, not a relaxation of the HR one. Every handler below is scoped to
//  `subject.employeeID === req.EMid` at the QUERY level rather than by checking after
//  loading, so there is no path on which another person's letter is even fetched.
//
//  WHAT AN EMPLOYEE MAY SEE is narrower than what HR sees, deliberately:
//    • only letters actually issued TO THEM — never a draft, a letter awaiting approval,
//      a rejected one, or a failed one. A letter their HR is still deciding about is not
//      a document they have been given.
//    • their own org's `letterConfig.allowEmployeeDownload` still governs the stored PDF
//      (enforced in SecureFile.controller.js), so an org that keeps letters internal is
//      respected here too.
// ═══════════════════════════════════════════════════════════════════════════════

// The rule lives in utils/letterVisibility.js — status AND released — so this controller and
// SecureFile.controller.js cannot drift into disagreeing about what an employee may see.


// ─── GET /api/v1/letter/my ────────────────────────────────────────────────────

export const HandleGetMyLetters = async (req, res) => {
    try {
        if (!req.EMid) return bad(res, 'This endpoint is for employees only');

        const letters = await IssuedLetter.find({
            'subject.employeeID': req.EMid,
            ...subjectVisibleFilter(),
        })
            .select('-renderedHtml -promptValues')   // large, and none of it is the employee's business
            .sort({ issuedAt: -1, createdAt: -1 })
            .limit(200)
            .lean();

        return res.status(200).json({
            success: true,
            message: 'Letters fetched successfully',
            data: letters,
            type: 'MyLetters',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── GET /api/v1/letter/my/:letterID ──────────────────────────────────────────

/**
 * One letter, WITH its canonical HTML — this is what the employee actually reads, and
 * what their browser rasterizes into the stored PDF.
 */
export const HandleGetMyLetter = async (req, res) => {
    try {
        if (!req.EMid) return bad(res, 'This endpoint is for employees only');

        const letter = await IssuedLetter.findOne({
            _id: req.params.letterID,
            'subject.employeeID': req.EMid,
            ...subjectVisibleFilter(),
        }).lean();
        // One message for "no such letter" and "not yours": distinguishing them would make
        // this a probe for which letter ids exist.
        if (!letter) return res.status(404).json({ success: false, message: 'Letter not found' });

        return res.status(200).json({
            success: true,
            message: 'Letter fetched successfully',
            data: letter,
            type: 'MyLetter',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── POST /api/v1/letter/my/:letterID/acknowledge ─────────────────────────────

/**
 * THE EMPLOYEE E-SIGNATURE.
 *
 * The candidate half of this shipped in Phase 4 (`Careers.controller.js HandleRespondOffer`
 * — OTP + typed name). This is the employee equivalent, and it records the SAME
 * `acknowledgement` sub-document so a signed letter looks identical whoever signed it.
 *
 * The difference is the method: a candidate is a stranger and has to prove their email
 * with an OTP, whereas an employee arrived here through an authenticated session — the
 * session IS the identity proof, so the method recorded is `typed`, matching what the
 * model already declares in ACKNOWLEDGEMENT_METHODS.
 *
 * TYPED NAME, NOT A CLICK. The policy-acknowledgement flow elsewhere in this app is a
 * confirm button, which is fine for "I have read the leave policy". A letter is a document
 * that binds the person named on it, so what is captured is a name they typed, the time,
 * and the IP — the same three things the candidate path captures.
 */
export const HandleAcknowledgeMyLetter = async (req, res) => {
    try {
        if (!req.EMid) return bad(res, 'This endpoint is for employees only');

        const signedName = str(req.body.signedName).trim();
        if (!signedName) return bad(res, 'Type your full name to sign this letter');

        // A document write, not updateOne: IssuedLetter's subject rule is a PATH VALIDATOR
        // and path validators do not run on query-level writes.
        const letter = await IssuedLetter.findOne({
            _id: req.params.letterID,
            'subject.employeeID': req.EMid,
        });
        if (!letter) return res.status(404).json({ success: false, message: 'Letter not found' });

        if (!isVisibleToSubject(letter)) {
            // A HELD letter is deliberately not named as such — the employee has not been
            // given it yet, so "it is waiting to be released" would disclose that it exists.
            return bad(res, `This letter is "${letter.status}" — only a letter that has been issued to you can be signed.`);
        }
        if (letter.acknowledgement?.acknowledgedAt) {
            // Already signed. Reported as success: the caller's goal is satisfied, and an
            // error here would make a double-click look like a failure to sign.
            return res.status(200).json({
                success: true,
                message: 'You have already signed this letter',
                data: { alreadyAcknowledged: true, acknowledgedAt: letter.acknowledgement.acknowledgedAt },
                type: 'LetterAlreadyAcknowledged',
            });
        }

        letter.acknowledgement = {
            ...(letter.acknowledgement?.toObject?.() || letter.acknowledgement || {}),
            acknowledgedAt: new Date(),
            signedName,
            signedFromIp: str(req.ip || req.headers['x-forwarded-for']),
            method: 'typed',
        };
        // 'acknowledged' outranks 'materialized' — signing is never walked backwards by a
        // later rasterization, and rasterization never overwrites a signature.
        letter.status = 'acknowledged';
        await letter.save();

        logAction(req, 'UPDATE', 'IssuedLetter', letter._id, 'IssuedLetter', null, letter.toObject(),
            `Letter acknowledged by subject: ${letter.referenceNumber || letter._id} — signed "${signedName}"`);

        return res.status(200).json({
            success: true,
            message: 'Thank you — your acknowledgement has been recorded.',
            data: letter,
            type: 'LetterAcknowledged',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── GET /api/v1/letter/:letterID ─────────────────────────────────────────────

export const HandleGetIssuedLetter = async (req, res) => {
    try {
        const letter = await IssuedLetter.findById(req.params.letterID).lean();
        if (!letter) return res.status(404).json({ success: false, message: 'Letter not found' });
        if (!(await guardOrgScope(req, res, letter.organizationID))) return;

        return res.status(200).json({
            success: true,
            message: 'Letter fetched successfully',
            data: letter,
            type: 'GetIssuedLetter',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};
