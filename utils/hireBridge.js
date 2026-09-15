// ─────────────────────────────────────────────────────────────────────────────
//  Hire-bridge — convert a HIRED JobApplication into a Digital BrandAI Employee + onboarding.
//  THE core recruitment↔HRMS integration. Strictly gated:
//    1. Tenant must be entitled to BOTH `recruitmentEnabled` AND `hrmsEnabled`.
//    2. Org toggle featuresConfig.recruitmentConfig.autoConvertHiredToEmployee = true.
//  Reuses the canonical employee-creation primitives (employeeFactory) + probation
//  kickoff so a hired candidate lands exactly like an Admin-created employee.
//  Never throws into the caller's request — returns a structured result.
// ─────────────────────────────────────────────────────────────────────────────
import bcrypt from 'bcrypt';
import { Employee } from '../models/Employee.model.js';
import { Organization } from '../models/Organization.model.js';
import { Probation } from '../models/Probation.model.js';
import { buildEmployeeDoc, DEFAULT_TEMP_PASSWORD } from './employeeFactory.js';
import { generateEmployeeCode } from './empCodeGenerator.js';
import { resolveLeavePlanForEmployee } from './leavePlanResolver.js';
import { GenerateVerificationToken } from './generateverificationtoken.js';
import { orgHasFeature } from '../middlewares/requirePlanFeature.js';

const splitName = (full) => {
    const parts = String(full || '').trim().split(/\s+/);
    return { firstname: parts[0] || 'New', lastname: parts.slice(1).join(' ') || '' };
};

/**
 * @returns {Promise<{converted:boolean, employeeId?:string, skipped?:boolean, reason?:string}>}
 */
export const convertHiredApplicationToEmployee = async ({ application, job, actor = {} }) => {
    try {
        if (application.convertedEmployeeID) return { converted: false, skipped: true, reason: 'already_converted' };

        const orgId = application.organizationID;
        const org = await Organization.findById(orgId).select('name featuresConfig employees defaultProbationDays').lean();
        if (!org) return { converted: false, skipped: true, reason: 'org_not_found' };

        // ── Gate 1: org toggle ──────────────────────────────────────────────────
        const cfg = org.featuresConfig?.recruitmentConfig || {};
        if (cfg.autoConvertHiredToEmployee !== true) return { converted: false, skipped: true, reason: 'auto_convert_disabled' };

        // ── Gate 2: tenant must hold BOTH module entitlements ────────────────────
        const [recruit, hrms] = await Promise.all([
            orgHasFeature(orgId, 'recruitmentEnabled'),
            orgHasFeature(orgId, 'hrmsEnabled'),
        ]);
        if (!recruit || !hrms) return { converted: false, skipped: true, reason: 'missing_entitlement' };

        // Employee model requires department + designation — taken from the job.
        // ── Internal hire: candidate is ALREADY an active employee ────────────────
        // Don't create a duplicate — link the application to the existing employee.
        const email = application.candidateEmail ? String(application.candidateEmail).toLowerCase().trim() : null;
        const phone = application.candidatePhone ? String(application.candidatePhone).trim() : null;
        const existingEmp = await Employee.findOne({
            status: 'Active',
            $or: [
                ...(email ? [{ email }] : []),
                ...(phone ? [{ contactnumber: phone }] : []),
            ],
        }).select('_id empCode');
        if (existingEmp) {
            application.convertedEmployeeID = existingEmp._id;
            await application.save();
            return { converted: false, linked: true, employeeId: String(existingEmp._id), empCode: existingEmp.empCode, reason: 'linked_existing_employee' };
        }

        // ── New hire: need department + designation to create the Employee ────────
        const department = job?.departmentID || null;
        const designation = job?.designationID || null;
        if (!department || !designation) {
            return { converted: false, skipped: true, reason: 'job_missing_department_or_designation' };
        }

        const { firstname, lastname } = splitName(application.candidateName);
        const empCode = await generateEmployeeCode(orgId, { departmentId: department, designationId: designation });
        const passwordHash = await bcrypt.hash(DEFAULT_TEMP_PASSWORD, 10);
        const joiningDate = application.offer?.joiningDate || new Date();
        // Probation length comes from the org's configured default (NOT hardcoded).
        // If kickoff is on but the org hasn't set a default, fall back to 0 → no probation
        // record is created (rather than inventing a duration).
        const probationPeriodDays = cfg.kickoffProbation ? (Number(org.defaultProbationDays) || 0) : 0;

        const input = {
            firstname, lastname,
            email: application.candidateEmail,
            contactnumber: application.candidatePhone,
            organizationID: orgId,
            joiningDate,
            probationPeriodDays,
        };
        const doc = buildEmployeeDoc(input, { department, designation, jobGrade: job?.jobGradeID || null }, {
            passwordHash,
            empCode,
            role: cfg.defaultRoleOnHire || 'Employee',
            createdByType: actor.type || 'HumanResources',
            createdById: actor.id || null,
            verificationtoken: GenerateVerificationToken(6),
            // People-mapping: the new hire reports to the job's hiring manager (if set).
            ...(job?.hiringManagerID ? { reportingManagerIDs: [job.hiringManagerID] } : {}),
        });

        // Map the new HRMS employee back to its recruitment origin (both-way link).
        doc.hiredFromApplicationID = application._id;
        doc.sourceCandidateID = application.candidate || null;

        const employee = await Employee.create(doc);

        // Resolve & link a leave plan (balance seeding follows the org's normal flow).
        try {
            const plan = await resolveLeavePlanForEmployee(employee, orgId);
            if (plan?._id) { employee.leavePlanID = plan._id; await employee.save(); }
        } catch { /* non-fatal */ }

        // Probation kickoff
        if (cfg.kickoffProbation && probationPeriodDays > 0) {
            try {
                const start = new Date(joiningDate);
                const end = new Date(start);
                end.setDate(end.getDate() + probationPeriodDays);
                await Probation.create({
                    employee: employee._id,
                    organizationID: orgId,
                    probationStartDate: start,
                    durationMonths: Math.max(1, Math.round(probationPeriodDays / 30)),
                    probationEndDate: end,
                    status: 'On-Probation',
                    createdBy: actor.id || null,
                    createdByType: actor.type || 'HumanResources',
                    notes: 'Auto-created from recruitment hire-bridge',
                });
                employee.probationStatus = 'On-Probation';
                await employee.save();
            } catch { /* non-fatal */ }
        }

        // ── Carry EVERY candidate-issued letter across ──
        // Each letter was issued to a CANDIDATE, so it has no employee and no vault row.
        // The moment that candidate becomes an employee, every such letter is part of their
        // employment file — and if it is not moved now, nothing ever moves it: the
        // candidate record stops being the subject of anything.
        //
        // Deliberately NOT keyed off `application.offer.offerLetterIssuedLetterID` — that is
        // a single field `persistLetterPdf` overwrites on EVERY candidate-subject letter tied
        // to this application (Offer, Letter of Intent, Joining Instructions, Internship
        // Offer, …), so it can only ever remember the most recently issued one. A candidate
        // who receives a Letter of Intent before the formal Offer would have the LOI's link
        // silently overwritten the moment the Offer issues — the LOI would then never get an
        // `employeeID` and never reach the vault, despite shipping with `storeToVault: true`.
        // Querying every unlinked candidate letter for this application is the actual
        // invariant this hook needs: "every letter this candidate received now belongs to
        // this employee", not "the one letter a single field happened to point at last".
        //
        // The subject is RE-POINTED rather than copied: one letter, one reference number,
        // one legal document. `kind` stays 'candidate' because that is what it was issued
        // as, and the model's path validator is satisfied either way (the application id is
        // still set). Lazy-imported and non-fatal, like every other lifecycle hook here.
        try {
            const { IssuedLetter } = await import('../models/IssuedLetter.model.js');
            const candidateLetters = await IssuedLetter.find({
                'subject.kind': 'candidate',
                'subject.jobApplicationID': application._id,
                'subject.employeeID': null,
            });
            if (candidateLetters.length) {
                const { EmployeeDocument, EMPLOYEE_DOCUMENT_TYPES } = await import('../models/EmployeeDocument.model.js');
                const { LetterType } = await import('../models/LetterType.model.js');
                for (const letter of candidateLetters) {
                    try {
                        letter.subject.employeeID = employee._id;
                        letter.subject.snapshotEmpCode = empCode;
                        await letter.save();   // document write — keeps the path validator live

                        // The vault row needs the PDF, which may not exist yet. When it does,
                        // file it; when it does not, `HandleAttachLetterPdf` / the server
                        // materialize path files it later because `subject.employeeID` is now set.
                        if (!letter.filePath) continue;
                        // The letter type decides its own vault category — same derivation as
                        // HandleAttachLetterPdf, so a company that files these under a custom
                        // category gets that here too.
                        const lt = await LetterType.findById(letter.letterTypeID).select('policy').lean();
                        if (lt?.policy?.storeToVault === false) continue;
                        const docType = EMPLOYEE_DOCUMENT_TYPES.includes(lt?.policy?.vaultDocType)
                            ? lt.policy.vaultDocType
                            : 'OfferLetter';
                        const already = await EmployeeDocument.findOne({ fileUrl: letter.filePath }).select('_id').lean();
                        if (already) continue;
                        const vaultDoc = await EmployeeDocument.create({
                            employee: employee._id,
                            organizationID: orgId,
                            docType,
                            title: `${letter.letterTypeLabel}${letter.referenceNumber ? ` — ${letter.referenceNumber}` : ''}`,
                            fileUrl: letter.filePath,
                            fileName: `${letter.referenceNumber || letter._id}.pdf`,
                            contentType: 'application/pdf',
                            issueDate: letter.issuedAt || new Date(),
                            uploadedBy: actor.id || null,
                            uploadedByRole: actor.type || 'HumanResources',
                            notes: 'Carried over from recruitment when the candidate was hired.',
                        });
                        letter.delivery.vaultDocumentID = vaultDoc._id;
                        await letter.save();
                    } catch { /* one letter's carry-over must not block the others or the hire */ }
                }
            }
        } catch { /* non-fatal — a missing letter must never block onboarding */ }

        // Link employee to the org + back-reference on the application
        await Organization.findByIdAndUpdate(orgId, { $addToSet: { employees: employee._id } });
        application.convertedEmployeeID = employee._id;
        await application.save();

        // ── Auto-issue the appointment letter for the new joiner (non-fatal) ──
        // The offer letter above was issued to the CANDIDATE and has just been re-pointed
        // at this employee; this is the separate, employee-subject letter that a company
        // issues on joining. It is not a duplicate — different letter type, different
        // numbering series, and the shipped `appointment` type is what carries the
        // `employee.hire` binding.
        //
        // ⚠️ This whole function is already wrapped in a try/catch that returns
        // `{converted: false}` — so a throw here would report a SUCCESSFUL hire as a
        // failed one. Its own try/catch is not decoration.
        try {
            const { runTrigger } = await import('../services/LetterTrigger.service.js');
            await runTrigger({
                event: 'employee.hire',
                employeeID: employee._id,
                organizationID: orgId,
                sourceID: employee._id,
                promptValues: {
                    proposed_joining: employee.joiningDate,
                    actual_joining_date: employee.joiningDate,
                    effective_date: employee.joiningDate,
                },
                actorId: actor.id,
                actorType: actor.type === 'Admin' ? 'Admin' : 'HR',
            });
        } catch { /* non-fatal — a missing letter must never block onboarding */ }

        return { converted: true, employeeId: String(employee._id), empCode };
    } catch (error) {
        return { converted: false, skipped: true, reason: 'error', error: error.message };
    }
};
