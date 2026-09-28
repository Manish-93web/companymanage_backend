/**
 * LetterType.controller.js
 *
 * CRUD for LetterType — the DATA that replaced the old hardcoded `Template.category`
 * enum. See models/LetterType.model.js and Docs/LETTER_TEMPLATE_ENGINE_PLAN.md §4.1.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * SYSTEM DEFAULTS ARE READ-ONLY TO TENANTS — POLICY (chosen and applied consistently)
 *
 * A row with `isSystemDefault: true` has `organizationID: null` and is SHARED by every
 * tenant in the deployment (and, for shared-DB tenants, literally the same document).
 * Editing or deleting one would silently change every other company's letter set and
 * would corrupt `numbering.counter`, which is live allocator state.
 *
 * Therefore:
 *   - UPDATE / DELETE against a system default returns **400** with
 *     `{ requiresClone: true, letterTypeID }` telling the caller to clone it first.
 *     We deliberately do NOT auto-clone on write: an implicit clone makes a PATCH
 *     return a different _id than the caller sent, which silently breaks optimistic UI
 *     and makes "why did my edit not apply to X?" unanswerable. The clone is an
 *     explicit, separate call.
 *   - CLONE (`POST /clone/:letterTypeID`) copies the system row into the caller's org,
 *     resetting `numbering.counter`/`counterCycle` to a fresh series. From then on the
 *     org row wins over the system row of the same `key` in the list endpoint.
 *   - Only a DigitalBrandAI super-admin (req.AdminId, no req.ORGID) may create/edit system rows.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Other invariants enforced here:
 *   - `numbering.counter` / `numbering.counterCycle` are NEVER writable from a request
 *     body. They are advanced atomically by the reference-number allocator; accepting
 *     them from the client would produce duplicate reference numbers (which the unique
 *     partial index on IssuedLetter{organizationID, referenceNumber} then rejects).
 *   - A type that anything still points at cannot be deleted or deactivated (409 +
 *     per-path counts). Three paths, not one: IssuedLetter.letterTypeID (issued letters
 *     snapshot the key/label, but the type still backs re-issue, numbering continuity and
 *     acknowledgement), Template.letterTypeID (orphaned templates), and
 *     Organization.letterConfig.signatories[].appliesToLetterTypes (VariableResolver
 *     filters on it, so a dangling id makes the signature block silently DISAPPEAR).
 *   - Every list read resolves exact org > nearest ancestor > system default via
 *     utils/letterScope.js — the same rule as every other inheritable setting.
 */

import mongoose from 'mongoose';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    LetterType,
    LETTER_SUBJECT_TYPES,
    LETTER_MODULES,
    LETTER_TRIGGER_EVENTS,
    PROMPT_FIELD_TYPES,
    NUMBERING_RESET_CYCLES,
    LETTER_APPROVER_MODES,
    LETTER_APPROVER_USER_TYPES,
} from '../models/LetterType.model.js';
import { IssuedLetter } from '../models/IssuedLetter.model.js';
import { Template } from '../models/Template.model.js';
import { Organization } from '../models/Organization.model.js';
import { EMPLOYEE_DOCUMENT_TYPES } from '../models/EmployeeDocument.model.js';
import { LETTER_TRIGGER_CATALOG, triggerSupplies } from '../config/letterTriggerCatalog.js';
import { unsatisfiablePrompts } from '../utils/letterPrompts.js';
import { guardOrgScope, resolveScopedOrgIds } from '../utils/orgScopeGuard.js';
import { resolveAutoSourceValues, AUTO_SOURCES, AUTO_SOURCE_TOKENS } from '../utils/letterServiceConditions.js';
import {
    resolveLetterScopeOrgIds,
    buildLetterScopeFilter,
    buildLetterTypeScopeFilter,
    mergeByScopePrecedence,
} from '../utils/letterScope.js';
import { logAction } from '../utils/logger.js';

import { str, parseBool, isPlainObject } from '../utils/requestCoerce.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ─── Helpers ──────────────────────────────────────────────────────────────────

const resolveOrgId = (req) =>
    req.query.organizationID || req.body.organizationID || req.ORGID || req.AdminOrgId || null;

const currentUserId = (req) => req.userId || req.HRid || req.AdminId || req.EMid || null;

/**
 * Permission keys, read once from the same registry `utils/seedPermissions.js` seeds from
 * (repo rule: no hardcoded enums). `policy.approverPermission` previously accepted '' or
 * any typo, which produced an approval step nobody in the org could ever satisfy.
 */
let PERMISSION_KEYS = null;
const permissionKeys = () => {
    if (PERMISSION_KEYS) return PERMISSION_KEYS;
    try {
        const raw = fs.readFileSync(path.join(__dirname, '../config/permissions_registry.json'), 'utf8');
        PERMISSION_KEYS = new Set(JSON.parse(raw).map((p) => p?.key).filter(Boolean));
    } catch {
        PERMISSION_KEYS = new Set();   // registry unreadable → fall back to "don't block"
    }
    return PERMISSION_KEYS;
};

// A merge-field identifier must be a safe, lowercase, JS/Handlebars-addressable token.
const MERGE_KEY_RE = /^[a-z][a-z0-9_]*$/;
// The letter type's own key follows the same rule (templates/triggers resolve by it).
const TYPE_KEY_RE = /^[a-z][a-z0-9_]*$/;

const bad = (res, message, extra = {}) =>
    res.status(400).json({ success: false, message, ...extra });

const isValidId = (id) => mongoose.Types.ObjectId.isValid(id);

// `assignedOrganizationIDs` is only ever writable by the super-admin on a system-default
// row. Silently drops anything that is not a real ObjectId rather than 400ing.
const sanitizeAssignedOrgIds = (raw) =>
    (Array.isArray(raw) ? raw : []).filter((id) => mongoose.Types.ObjectId.isValid(id));

/**
 * Validate + normalize promptFields[]. Returns { error } or { value }.
 * Keys must be safe merge identifiers and unique within the type.
 */
const sanitizePromptFields = (raw) => {
    if (!Array.isArray(raw)) return { error: 'promptFields must be an array' };
    const seen = new Set();
    const value = [];

    for (let i = 0; i < raw.length; i++) {
        const f = raw[i] || {};
        const key = str(f.key).trim();
        if (!key) return { error: `promptFields[${i}]: key is required` };
        if (!MERGE_KEY_RE.test(key)) {
            return {
                error: `promptFields[${i}]: key "${key}" is not a valid merge field name. Use lowercase letters, digits and underscores, starting with a letter (e.g. offered_ctc).`,
            };
        }
        if (seen.has(key)) return { error: `promptFields: duplicate key "${key}"` };
        seen.add(key);

        const label = str(f.label).trim();
        if (!label) return { error: `promptFields[${i}] ("${key}"): label is required` };

        const type = f.type === undefined ? 'text' : str(f.type);
        if (!PROMPT_FIELD_TYPES.includes(type)) {
            return { error: `promptFields[${i}] ("${key}"): invalid type "${type}". Allowed: ${PROMPT_FIELD_TYPES.join(', ')}` };
        }

        const options = Array.isArray(f.options) ? f.options.map(str).filter(Boolean) : [];
        if (type === 'select' && options.length === 0) {
            return { error: `promptFields[${i}] ("${key}"): a select field needs at least one option` };
        }

        // WHITELISTED, not dropped. `autoSource` is what makes a field read the company's
        // own Working Hours instead of asking for them again — and this function rebuilds
        // every field from scratch, so a key it does not name is DELETED by any save. The
        // letter-type editor round-trips promptFields (GET → form → PATCH), so leaving it
        // out would silently turn the resolved field back into a blank text box the first
        // time anyone renamed a label. Same clobber shape as the profile dialogs that wiped
        // roles they never showed.
        const autoSource = str(f.autoSource).trim();
        if (autoSource && !AUTO_SOURCE_TOKENS.includes(autoSource)) {
            return {
                error: `promptFields[${i}] ("${key}"): unknown autoSource "${autoSource}". Allowed: ${AUTO_SOURCE_TOKENS.join(', ')}`,
            };
        }

        value.push({
            key,
            label,
            type,
            options,
            required: !!f.required,
            // Both are shown to the user filling the letter in — `String(null)` would put
            // the word "null" in the input box and the hint text under it.
            defaultValue: str(f.defaultValue),
            helpText: str(f.helpText),
            order: Number.isFinite(Number(f.order)) ? Number(f.order) : i,
            autoSource,
        });
    }
    return { value };
};

/**
 * Whitelisted numbering fields. `counter` and `counterCycle` are intentionally absent —
 * they are allocator-owned and are stripped from every request body.
 */
const NUMBERING_WRITABLE = ['enabled', 'pattern', 'prefix', 'padding', 'resetCycle'];

// A reference-number prefix ends up in a unique-indexed string printed on a legal
// document — same rule (and same regex) as `letterConfig.referencePrefix`.
const NUMBERING_PREFIX_RE = /^[A-Z0-9][A-Z0-9\-_]{0,15}$/;

const sanitizeNumbering = (raw) => {
    if (!isPlainObject(raw)) return { error: 'numbering must be an object' };
    const out = {};
    if (raw.enabled !== undefined) {
        const b = parseBool(raw.enabled);
        if (b === undefined) return { error: 'numbering.enabled must be true or false' };
        out.enabled = b;
    }
    if (raw.pattern !== undefined) {
        const pattern = str(raw.pattern).trim();
        // Numbering that is on but has no {SEQ} renders the SAME reference number every
        // time; the unique partial index on IssuedLetter then rejects the second letter
        // and this type can never issue again. Catch it at config time, not issue time.
        if (out.enabled !== false) {
            if (!pattern) return { error: 'numbering.pattern is required when numbering is enabled' };
            if (!pattern.includes('{SEQ}')) {
                return { error: 'numbering.pattern must contain {SEQ} — without it every letter would get an identical reference number' };
            }
        }
        // `/` is legitimate in a pattern (the default is `{PREFIX}/{FY}/{SEQ}`), but the
        // rendered value is used as a filename component, so `..` and line breaks are not.
        if (/[\r\n]/.test(pattern) || pattern.includes('..')) {
            return { error: 'numbering.pattern cannot contain line breaks or ".."' };
        }
        out.pattern = pattern;
    }
    if (raw.prefix !== undefined) {
        // Uppercased on the way in, exactly like LetterConfig's referencePrefix, so the
        // same series never splits into "HR/…" and "hr/…".
        const prefix = str(raw.prefix).trim().toUpperCase();
        if (prefix && !NUMBERING_PREFIX_RE.test(prefix)) {
            return { error: 'numbering.prefix must be 1-16 characters: letters, digits, hyphen or underscore' };
        }
        out.prefix = prefix;
    }
    if (raw.padding !== undefined) {
        const p = Number(raw.padding);
        if (!Number.isInteger(p) || p < 1 || p > 10) return { error: 'numbering.padding must be an integer between 1 and 10' };
        out.padding = p;
    }
    if (raw.resetCycle !== undefined) {
        if (!NUMBERING_RESET_CYCLES.includes(raw.resetCycle)) {
            return { error: `numbering.resetCycle must be one of: ${NUMBERING_RESET_CYCLES.join(', ')}` };
        }
        out.resetCycle = raw.resetCycle;
    }
    return { value: out };
};

const POLICY_BOOLEANS = ['requiresApproval', 'emailOnIssue', 'requiresAcknowledgement', 'storeToVault', 'allowBulk', 'holdForRelease'];

/**
 * `existing` is the row's current policy (empty on create). It is needed because
 * `approverPermission` is only meaningful when `requiresApproval` is on, and a PATCH may
 * set either half of that pair on its own.
 */
const sanitizePolicy = (raw, existing = {}) => {
    if (!isPlainObject(raw)) return { error: 'policy must be an object' };
    const out = {};
    for (const k of POLICY_BOOLEANS) {
        if (raw[k] === undefined) continue;
        const b = parseBool(raw[k]);
        if (b === undefined) return { error: `policy.${k} must be true or false` };
        out[k] = b;
    }

    const requiresApproval = out.requiresApproval !== undefined
        ? out.requiresApproval
        : !!existing.requiresApproval;

    if (raw.approverPermission !== undefined) out.approverPermission = str(raw.approverPermission).trim();

    if (requiresApproval) {
        const perm = out.approverPermission !== undefined
            ? out.approverPermission
            : str(existing.approverPermission).trim();
        // An approval step whose permission key is blank or misspelt can never be
        // satisfied by anyone — the letter would sit in "Pending approval" forever.
        if (!perm) {
            return { error: 'policy.approverPermission is required when policy.requiresApproval is true' };
        }
        const keys = permissionKeys();
        if (keys.size && !keys.has(perm)) {
            return { error: `policy.approverPermission "${perm}" is not a known permission key` };
        }
    }

    // ── Named-approver routing ──
    // `approverMode` and `approverUserID` are validated as a PAIR against the merged
    // (stored + incoming) state, because a PATCH may legitimately set either half alone:
    // switching to 'user' with an id already stored, or replacing the id while the mode is
    // unchanged. Validating them independently would let a letter type end up in
    // 'user' mode with no user — an approval nobody on earth can grant.
    if (raw.approverMode !== undefined) {
        if (!LETTER_APPROVER_MODES.includes(raw.approverMode)) {
            return { error: `policy.approverMode must be one of: ${LETTER_APPROVER_MODES.join(', ')}` };
        }
        out.approverMode = raw.approverMode;
    }
    if (raw.approverUserType !== undefined) {
        const t = str(raw.approverUserType);
        if (t !== '' && !LETTER_APPROVER_USER_TYPES.includes(t)) {
            return { error: `policy.approverUserType must be empty or one of: ${LETTER_APPROVER_USER_TYPES.join(', ')}` };
        }
        out.approverUserType = t;
    }
    if (raw.approverUserID !== undefined) {
        const id = str(raw.approverUserID).trim();
        if (id && !mongoose.Types.ObjectId.isValid(id)) {
            return { error: 'policy.approverUserID must be a valid id' };
        }
        out.approverUserID = id || null;
    }
    {
        const mode = out.approverMode !== undefined ? out.approverMode : (existing.approverMode || 'permission');
        const userID = out.approverUserID !== undefined ? out.approverUserID : (existing.approverUserID || null);
        if (mode === 'user' && !userID) {
            return { error: 'Choose the person who approves this letter, or switch approval back to "anyone with the permission".' };
        }
        // Default the type rather than demanding it: approval sits behind
        // VerifyHRorAdminToken, and an HR user is who that is in every tenant.
        if (mode === 'user') {
            const t = out.approverUserType !== undefined ? out.approverUserType : str(existing.approverUserType);
            if (!t) out.approverUserType = 'HumanResources';
        }
        // The EXISTENCE + SCOPE half is proved by the caller, which knows the letter type's
        // org (this function is pure and does not). Handing it back rather than checking a
        // 24-hex shape and calling it validated: an unchecked id here would let a client
        // name ANOTHER TENANT'S HR as the approver of this company's letters — the same
        // cross-tenant hole the `employee` prompt field had before validateEmployeeAnswers.
        if (mode === 'user' && userID) out.__validateApprover = String(userID);
    }

    if (raw.autoTriggerEvent !== undefined) {
        const ev = str(raw.autoTriggerEvent);
        if (ev !== '' && !LETTER_TRIGGER_EVENTS.includes(ev)) {
            return { error: `policy.autoTriggerEvent must be empty or one of: ${LETTER_TRIGGER_EVENTS.join(', ')}` };
        }
        out.autoTriggerEvent = ev;
    }
    if (raw.vaultDocType !== undefined) {
        const dt = str(raw.vaultDocType);
        if (!EMPLOYEE_DOCUMENT_TYPES.includes(dt)) {
            return { error: `policy.vaultDocType must be one of: ${EMPLOYEE_DOCUMENT_TYPES.join(', ')}` };
        }
        out.vaultDocType = dt;
    }
    return { value: out };
};

/**
 * Prove a named approver EXISTS and can actually approve this org's letters.
 *
 * `sanitizePolicy` is pure and DB-free, so it can only check the 24-hex shape — the same
 * split as `letterPrompts.js` vs `validateEmployeeAnswers`, and for the same reason: an
 * unchecked id would let a client name another tenant's HR as the approver of this
 * company's letters, and the UI presents this field as a dropdown so nothing would look
 * wrong until a letter sat pending forever.
 *
 * The eligible set is the org + its ANCESTORS, derived from the authority check itself —
 * see HandleGetApproverCandidates for why descendants are excluded.
 *
 * @returns {Promise<string>} an error message, or '' when the approver is fine
 */
const approverScopeError = async (policyValue, orgId) => {
    const approverID = policyValue?.__validateApprover;
    if (!approverID) return '';
    // A SYSTEM DEFAULT (organizationID: null) is one shared row used by every tenant. Naming
    // a person on it would route EVERY tenant's letters of that key to one company's HR —
    // who would then be refused by guardOrgScope on all of them. `HandleCloneLetterType`
    // already resets these fields on every clone for the same reason; this closes the other
    // door, a direct PATCH at the shared row.
    if (!orgId) {
        return 'A shared standard letter type cannot be routed to a named person — clone it into your organisation first, then choose an approver on your copy.';
    }

    const { fetchAncestorOrganizationIds } = await import('../utils/hierarchy.js');
    const { HumanResources } = await import('../models/HR.model.js');
    const { Admin } = await import('../models/Admin.model.js');

    // A platform Admin is cross-tenant by design and can approve anywhere.
    if (policyValue.approverUserType === 'Admin') {
        const admin = await Admin.findById(approverID).select('_id').lean();
        return admin ? '' : 'The chosen approver no longer exists.';
    }

    const ancestors = await fetchAncestorOrganizationIds(orgId);
    const eligible = new Set([String(orgId), ...ancestors.map(String)]);
    const hr = await HumanResources.findById(approverID).select('organizationID').lean();
    if (!hr) return 'The chosen approver no longer exists.';
    if (!eligible.has(String(hr.organizationID))) {
        // Deliberately explains the RULE rather than naming the person's org — the message
        // is shown to someone who may not be entitled to know that org exists.
        return 'The chosen approver must belong to this company or to a company above it in the group — anyone else would be blocked from approving the letter.';
    }
    return '';
};

/**
 * SECURITY/CORRECTNESS — `sanitizePolicy` only checked `autoTriggerEvent` against the enum
 * of known event names. `LetterAutomation.controller.js`'s dedicated `HandleUpdateBinding`
 * was purpose-built to ALSO check the event's subjectType matches this letter type's own
 * subjectType (hard-refused otherwise — an employee event can never issue a candidate
 * letter, every merge field would resolve blank) and to warn (not block) when a required
 * prompt field can't be supplied by the event. Neither check existed on this ordinary
 * PATCH /letter-type/update/:id path — the one the web UI's own LetterPolicyDialog.jsx
 * actually uses to save `autoTriggerEvent` day to day — so it could silently arm a letter
 * type to auto-send with a binding guaranteed to fail, with zero warning. Mirrors
 * HandleUpdateBinding's exact rule for consistency between the two write paths.
 */
const autoTriggerEventIssue = (event, subjectType, promptFields) => {
    if (!event) return {};
    const entry = LETTER_TRIGGER_CATALOG.find((e) => e.event === event);
    if (!entry) return { error: 'That is not an event a letter can be bound to.' };
    if (entry.subjectType !== subjectType) {
        return { error: `This letter is addressed to a ${subjectType}, but "${entry.label}" is about a ${entry.subjectType}. It could never be issued, so it has not been bound.` };
    }
    const missing = unsatisfiablePrompts(promptFields, triggerSupplies(event));
    if (missing.length) {
        return { warning: `Bound, but it will not produce a letter yet: "${entry.label}" cannot supply ${missing.map((m) => `"${m.label}"`).join(', ')}, which this letter requires. Make those fields optional, or issue this letter by hand.` };
    }
    return {};
};

/** Strip the internal marker before anything is persisted. */
const stripInternal = (policyValue) => {
    const { __validateApprover, ...clean } = policyValue || {};
    return clean;
};

// The 400 payload returned whenever a tenant tries to write to a shared system row.
const systemDefaultBlock = (res, doc, verb) =>
    res.status(400).json({
        success: false,
        message: `"${doc.label}" is a system default and cannot be ${verb} directly. Clone it to your organization first, then edit your copy.`,
        requiresClone: true,
        data: { letterTypeID: doc._id, key: doc.key },
    });

// May the caller act on system-default rows? Only the DigitalBrandAI super-admin.
const isSuperAdmin = (req) => !!req.AdminId && !req.ORGID;

/**
 * May this caller see/use a RESTRICTED system default (assignedOrganizationIDs)? An
 * unrestricted row (empty list, or absent on rows that predate the field) returns null
 * unconditionally — everyone may, unchanged from before this field existed. The
 * super-admin always may, regardless of assignment (they own the assignment itself).
 * Otherwise the caller's org (or an ancestor, via resolveLetterScopeOrgIds — the same
 * "own or ancestor" reach every other inheritable setting gets) must be in the list.
 *
 * Shared by HandleGetLetterType and HandleCloneLetterType so a restricted type can be
 * neither read nor cloned by an org it was not published to — checking only one of the
 * two would leave the other as a bypass.
 *
 * @returns {Promise<string|null>} an error message, or null when allowed
 */
const assignedSystemDefaultDenial = async (req, doc) => {
    if (!doc.assignedOrganizationIDs?.length || isSuperAdmin(req)) return null;
    const orgId = resolveOrgId(req);
    if (!orgId) return 'Organization ID is required';
    const scopeOrgIds = await resolveLetterScopeOrgIds(orgId);
    const scopeSet = new Set(scopeOrgIds.map(String));
    const visible = doc.assignedOrganizationIDs.some((id) => scopeSet.has(String(id)));
    return visible ? null : 'This letter type is not available to your organisation.';
};

/** Count IssuedLetter rows referencing this type (used by the key-immutability guard). */
const countIssued = (letterTypeID) => IssuedLetter.countDocuments({ letterTypeID });

/**
 * Everything that would break if this type vanished or went inactive. Counting only
 * IssuedLetter was not enough:
 *   - Template.letterTypeID  → the org's letter templates would be orphaned; the composer
 *     resolves the type by id and would have nothing to render.
 *   - Organization.letterConfig.signatories[].appliesToLetterTypes → VariableResolver
 *     FILTERS signatories on this list, so a dangling id does not error, it silently drops
 *     the signature block off the letter. That is the worst failure mode of the three.
 */
const countTypeReferences = async (letterTypeID) => {
    const [issuedCount, templateCount, signatoryCount] = await Promise.all([
        IssuedLetter.countDocuments({ letterTypeID }),
        Template.countDocuments({ letterTypeID }),
        Organization.countDocuments({ 'letterConfig.signatories.appliesToLetterTypes': letterTypeID }),
    ]);
    return {
        issuedCount,
        templateCount,
        signatoryCount,
        total: issuedCount + templateCount + signatoryCount,
    };
};

/** Human-readable "what is still pointing at it" clause for the 409 message. */
const describeRefs = (r) => [
    `${r.issuedCount} issued letter${r.issuedCount === 1 ? '' : 's'}`,
    `${r.templateCount} template${r.templateCount === 1 ? '' : 's'}`,
    `${r.signatoryCount} signatory rule${r.signatoryCount === 1 ? '' : 's'}`,
].join(', ');

// ─── LIST ─────────────────────────────────────────────────────────────────────
/**
 * GET /api/v1/letter-type/all
 *
 * Returns one row per `key`, resolved **exact org > nearest ancestor > system default**
 * (utils/letterScope.js), mirroring every other inheritable setting in the app.
 *
 * ORDER OF OPERATIONS MATTERS. This used to push the caller's filters (active /
 * subjectType / module / search) into BOTH the org query and the system query and then
 * dedupe on the already-filtered rows. Two bugs fell out of that:
 *   1. an org row excluded by the filter stopped shadowing the system row it overrides,
 *      so the SYSTEM row reappeared and the org's customisation looked reverted;
 *   2. ancestors were never queried at all, so a subsidiary could not see its parent's
 *      letter types.
 * So: query the whole scope unfiltered, merge by precedence, THEN filter in JS.
 *
 * Query: ?organizationID= &active=true|false &subjectType= &module= &search=
 */
export const HandleAllLetterTypes = async (req, res) => {
    try {
        const orgId = resolveOrgId(req);
        if (!orgId && !isSuperAdmin(req)) {
            return bad(res, 'Organization ID is required');
        }
        if (orgId && !(await guardOrgScope(req, res, orgId))) return;

        // 1. Everything this org may USE — own org, ancestors, system defaults. No
        //    predicate here that could hide a shadowing row.
        const scopeOrgIds = await resolveLetterScopeOrgIds(orgId);
        const scopeFilter = orgId
            ? buildLetterTypeScopeFilter(scopeOrgIds)
            // A super-admin with no org context sees every tenant's OWN letter types —
            // never a resurrected system-default row (organizationID: null; the shipped
            // catalog is retired, Docs/LETTERS_HOW_IT_WORKS.md §0), which a stale backend
            // copy could still write. Each row is tagged with its owning org's name below.
            : { organizationID: { $ne: null } };
        const rows = await LetterType.find(scopeFilter).lean();

        // 2. Collapse to one row per key — but ONLY within a single org's own scope chain.
        //    Across UNRELATED tenants "offer_letter" is not one row shadowing another, it is
        //    two companies' own letters, and merging by key would silently drop one of them.
        //    So the org-less (cross-tenant) branch skips the merge and instead attaches each
        //    row's owning org's name, for an "Offer Letter - Packmen Exim" style label.
        let resolved;
        if (orgId) {
            resolved = mergeByScopePrecedence(rows, scopeOrgIds, 'key');
        } else {
            const orgIds = [...new Set(rows.map((r) => String(r.organizationID)))];
            const orgs = await Organization.find({ _id: { $in: orgIds } }).select('name').lean();
            const orgNameById = new Map(orgs.map((o) => [String(o._id), o.name]));
            resolved = rows.map((r) => ({
                ...r,
                source: 'organization',
                inheritedFrom: null,
                isOverride: false,
                organizationName: orgNameById.get(String(r.organizationID)) || '',
            }));
        }

        // 3. Only NOW apply the caller's filters, to the winners.
        const wantActive = (req.query.active !== undefined && req.query.active !== '')
            ? (req.query.active === 'true' || req.query.active === true)
            : null;
        const searchRx = req.query.search
            ? new RegExp(String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
            : null;

        const merged = resolved.filter((r) => {
            if (req.query.subjectType && r.subjectType !== req.query.subjectType) return false;
            if (req.query.module && r.module !== req.query.module) return false;
            if (wantActive !== null && !!r.active !== wantActive) return false;
            if (searchRx && !(searchRx.test(str(r.label)) || searchRx.test(str(r.key)) || searchRx.test(str(r.description)))) return false;
            return true;
        }).sort((a, b) => {
            // Cross-tenant listing: group by owning org first, so the picker reads as
            // company-by-company rather than an interleaved jumble.
            if (!orgId) {
                const orgCompare = String(a.organizationName || '').localeCompare(String(b.organizationName || ''));
                if (orgCompare) return orgCompare;
            }
            return (a.order - b.order) || String(a.label).localeCompare(String(b.label));
        });

        return res.status(200).json({
            success: true,
            message: 'Letter types fetched successfully',
            data: merged,
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── GET ONE ──────────────────────────────────────────────────────────────────
export const HandleGetLetterType = async (req, res) => {
    try {
        const { letterTypeID } = req.params;
        if (!isValidId(letterTypeID)) return bad(res, 'Invalid letter type ID');

        const doc = await LetterType.findById(letterTypeID).lean();
        if (!doc) return res.status(404).json({ success: false, message: 'Letter type not found' });

        // System defaults (organizationID: null) are globally readable UNLESS restricted
        // via assignedOrganizationIDs. Org rows are scoped by guardOrgScope as before.
        // Without this, the list endpoint (HandleAllLetterTypes) could hide a restricted
        // type while this endpoint still served it to anyone who already had, or guessed,
        // its id.
        if (!doc.isSystemDefault) {
            if (!(await guardOrgScope(req, res, doc.organizationID))) return;
        } else {
            const denial = await assignedSystemDefaultDenial(req, doc);
            if (denial) return res.status(403).json({ success: false, message: denial });
        }

        return res.status(200).json({
            success: true,
            message: 'Letter type fetched successfully',
            data: { ...doc, source: doc.isSystemDefault ? 'system' : 'organization' },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── CREATE ───────────────────────────────────────────────────────────────────
export const HandleCreateLetterType = async (req, res) => {
    try {
        const body = req.body || {};
        const wantsSystem = body.isSystemDefault === true || body.isSystemDefault === 'true';

        if (wantsSystem && !isSuperAdmin(req)) {
            return res.status(403).json({
                success: false,
                message: 'Only a DigitalBrandAI super-admin can create a system-default letter type.',
            });
        }

        const orgId = wantsSystem ? null : resolveOrgId(req);
        if (!wantsSystem) {
            if (!orgId) return bad(res, 'Organization ID is required');
            if (!(await guardOrgScope(req, res, orgId))) return;
        }

        const key = str(body.key).trim().toLowerCase();
        if (!key) return bad(res, 'key is required');
        if (!TYPE_KEY_RE.test(key)) {
            return bad(res, 'key must be lowercase letters, digits and underscores, starting with a letter (e.g. deputation_letter)');
        }
        // `str` first: `String(null)` is "null", which passes a truthiness check and would
        // have been stored as the letter's visible label.
        const label = str(body.label).trim();
        if (!label) return bad(res, 'label is required');

        if (body.subjectType !== undefined && !LETTER_SUBJECT_TYPES.includes(body.subjectType)) {
            return bad(res, `subjectType must be one of: ${LETTER_SUBJECT_TYPES.join(', ')}`);
        }
        if (body.module !== undefined && !LETTER_MODULES.includes(body.module)) {
            return bad(res, `module must be one of: ${LETTER_MODULES.join(', ')}`);
        }

        const promptFields = sanitizePromptFields(body.promptFields === undefined ? [] : body.promptFields);
        if (promptFields.error) return bad(res, promptFields.error);

        // Allocator-owned state is stripped here, not merely ignored by the schema.
        const numbering = sanitizeNumbering(body.numbering === undefined ? {} : body.numbering);
        if (numbering.error) return bad(res, numbering.error);

        const policy = sanitizePolicy(body.policy === undefined ? {} : body.policy, {});
        if (policy.error) return bad(res, policy.error);
        const approverErr = await approverScopeError(policy.value, orgId);
        if (approverErr) return bad(res, approverErr);
        let autoTriggerWarning = '';
        if (policy.value.autoTriggerEvent) {
            const issue = autoTriggerEventIssue(policy.value.autoTriggerEvent, body.subjectType, promptFields.value);
            if (issue.error) return bad(res, issue.error);
            autoTriggerWarning = issue.warning || '';
        }

        const activeFlag = body.active === undefined ? true : parseBool(body.active);
        if (activeFlag === undefined) return bad(res, 'active must be true or false');

        const duplicate = await LetterType.findOne({ organizationID: orgId, key }).select('_id').lean();
        if (duplicate) {
            return bad(res, `A letter type with the key "${key}" already exists in this organization`);
        }

        const created = await LetterType.create({
            key,
            label,
            description: str(body.description),
            organizationID: orgId,
            isSystemDefault: wantsSystem,
            // Only meaningful when wantsSystem. Empty = every tenant sees it (unchanged
            // default behaviour); non-empty restricts it to those org trees.
            assignedOrganizationIDs: wantsSystem ? sanitizeAssignedOrgIds(body.assignedOrganizationIDs) : [],
            subjectType: body.subjectType || undefined,
            module: body.module || undefined,
            icon: body.icon ? str(body.icon) : undefined,
            order: Number.isFinite(Number(body.order)) ? Number(body.order) : 0,
            promptFields: promptFields.value,
            numbering: numbering.value,          // counter / counterCycle keep their schema defaults
            policy: stripInternal(policy.value),
            active: activeFlag,
            createdBy: currentUserId(req),
            updatedBy: currentUserId(req),
        });

        logAction(req, 'CREATE', 'LetterType', created._id, 'LetterType', null, created.toObject(),
            `Letter type created: ${created.label}`);

        return res.status(201).json({
            success: true,
            message: 'Letter type created successfully',
            data: created,
            warning: autoTriggerWarning || undefined,
        });
    } catch (error) {
        if (error?.code === 11000) {
            return bad(res, 'A letter type with this key already exists in this organization');
        }
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── UPDATE ───────────────────────────────────────────────────────────────────
/**
 * PATCH /api/v1/letter-type/update/:letterTypeID
 *
 * Whitelisted dot-notation $set only — sub-documents (numbering / policy) are never
 * replaced wholesale, so a partial form save cannot silently reset sibling fields or,
 * critically, the numbering counter.
 */
export const HandleUpdateLetterType = async (req, res) => {
    try {
        const { letterTypeID } = req.params;
        if (!isValidId(letterTypeID)) return bad(res, 'Invalid letter type ID');

        const doc = await LetterType.findById(letterTypeID).lean();
        if (!doc) return res.status(404).json({ success: false, message: 'Letter type not found' });

        if (doc.isSystemDefault && !isSuperAdmin(req)) return systemDefaultBlock(res, doc, 'edited');
        if (!doc.isSystemDefault && !(await guardOrgScope(req, res, doc.organizationID))) return;

        const body = req.body || {};
        const update = {};
        let autoTriggerWarning = '';

        if (body.label !== undefined) {
            // `String(null).trim()` is "null" — truthy — so `{label: null}` used to sail
            // past this check and rename the type to the word "null".
            const label = str(body.label).trim();
            if (!label) return bad(res, 'label cannot be empty');
            update.label = label;
        }
        if (body.description !== undefined) update.description = str(body.description);
        if (body.icon !== undefined) update.icon = str(body.icon);
        if (body.order !== undefined) {
            const o = Number(body.order);
            if (!Number.isFinite(o)) return bad(res, 'order must be a number');
            update.order = o;
        }
        if (body.subjectType !== undefined) {
            if (!LETTER_SUBJECT_TYPES.includes(body.subjectType)) {
                return bad(res, `subjectType must be one of: ${LETTER_SUBJECT_TYPES.join(', ')}`);
            }
            update.subjectType = body.subjectType;
        }
        if (body.module !== undefined) {
            if (!LETTER_MODULES.includes(body.module)) {
                return bad(res, `module must be one of: ${LETTER_MODULES.join(', ')}`);
            }
            update.module = body.module;
        }

        // `key` is immutable once letters exist — templates and triggers resolve by it.
        if (body.key !== undefined && str(body.key).trim().toLowerCase() !== doc.key) {
            const issued = await countIssued(doc._id);
            if (issued > 0) {
                return res.status(409).json({
                    success: false,
                    message: `Cannot change the key of "${doc.label}" — ${issued} letter(s) have already been issued against it.`,
                    data: { issuedCount: issued },
                });
            }
            const newKey = str(body.key).trim().toLowerCase();
            if (!TYPE_KEY_RE.test(newKey)) {
                return bad(res, 'key must be lowercase letters, digits and underscores, starting with a letter');
            }
            const clash = await LetterType.findOne({
                organizationID: doc.organizationID, key: newKey, _id: { $ne: doc._id },
            }).select('_id').lean();
            if (clash) return bad(res, `A letter type with the key "${newKey}" already exists in this organization`);
            update.key = newKey;
        }

        if (body.promptFields !== undefined) {
            const pf = sanitizePromptFields(body.promptFields);
            if (pf.error) return bad(res, pf.error);
            update.promptFields = pf.value;   // arrays are replaced as a unit by design
        }

        if (body.numbering !== undefined) {
            const n = sanitizeNumbering(body.numbering);
            if (n.error) return bad(res, n.error);
            for (const k of NUMBERING_WRITABLE) {
                if (n.value[k] !== undefined) update[`numbering.${k}`] = n.value[k];
            }
        }

        if (body.policy !== undefined) {
            // Pass the stored policy so approverPermission can be validated against the
            // EFFECTIVE requiresApproval, not just whatever this one PATCH happened to send.
            const p = sanitizePolicy(body.policy, doc.policy || {});
            if (p.error) return bad(res, p.error);
            // Scope-checked against the row's OWN org, not the caller's: a parent-company HR
            // editing a subsidiary's letter type must name someone who can approve THAT
            // subsidiary's letters.
            const approverErr = await approverScopeError(p.value, doc.organizationID);
            if (approverErr) return bad(res, approverErr);
            if (p.value.autoTriggerEvent !== undefined && p.value.autoTriggerEvent) {
                // Effective subjectType/promptFields — whatever THIS same PATCH is setting them
                // to, else the row's existing stored values.
                const effectiveSubjectType = body.subjectType !== undefined ? body.subjectType : doc.subjectType;
                const effectivePromptFields = update.promptFields !== undefined ? update.promptFields : (doc.promptFields || []);
                const issue = autoTriggerEventIssue(p.value.autoTriggerEvent, effectiveSubjectType, effectivePromptFields);
                if (issue.error) return bad(res, issue.error);
                if (issue.warning) autoTriggerWarning = issue.warning;
            }
            for (const [k, v] of Object.entries(stripInternal(p.value))) update[`policy.${k}`] = v;
        }

        // Only meaningful on a system default, and the guard above already restricts
        // writes to a system-default row to the super-admin — so reaching here with
        // `doc.isSystemDefault` true implies the caller is the super-admin.
        if (body.assignedOrganizationIDs !== undefined && doc.isSystemDefault) {
            update.assignedOrganizationIDs = sanitizeAssignedOrgIds(body.assignedOrganizationIDs);
        }

        // Deactivating is as consequential as deleting — same referential guard.
        if (body.active !== undefined) {
            const nextActive = parseBool(body.active);
            // Strict parse: `!!"false"` was `true`, so a form-encoded deactivate silently
            // became an activate and never reached the guard below.
            if (nextActive === undefined) return bad(res, 'active must be true or false');
            if (doc.active && !nextActive) {
                const refs = await countTypeReferences(doc._id);
                if (refs.total > 0) {
                    return res.status(409).json({
                        success: false,
                        message: `Cannot deactivate "${doc.label}" — it is still referenced by ${describeRefs(refs)}. Issued letters still resolve their type for re-issue, numbering and acknowledgement; templates and signatory rules would silently stop resolving.`,
                        data: refs,
                    });
                }
            }
            update.active = nextActive;
        }

        if (!Object.keys(update).length) return bad(res, 'No fields to update');

        update.updatedBy = currentUserId(req);

        const updated = await LetterType.findByIdAndUpdate(
            letterTypeID,
            { $set: update },
            { new: true, runValidators: true }
        ).lean();

        logAction(req, 'UPDATE', 'LetterType', letterTypeID, 'LetterType', doc, update,
            `Letter type updated: ${updated.label}`);

        return res.status(200).json({
            success: true,
            message: 'Letter type updated successfully',
            data: updated,
            warning: autoTriggerWarning || undefined,
        });
    } catch (error) {
        if (error?.code === 11000) {
            return bad(res, 'A letter type with this key already exists in this organization');
        }
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── DELETE ───────────────────────────────────────────────────────────────────
export const HandleDeleteLetterType = async (req, res) => {
    try {
        const { letterTypeID } = req.params;
        if (!isValidId(letterTypeID)) return bad(res, 'Invalid letter type ID');

        const doc = await LetterType.findById(letterTypeID).lean();
        if (!doc) return res.status(404).json({ success: false, message: 'Letter type not found' });

        if (doc.isSystemDefault && !isSuperAdmin(req)) return systemDefaultBlock(res, doc, 'deleted');
        if (!doc.isSystemDefault && !(await guardOrgScope(req, res, doc.organizationID))) return;

        const refs = await countTypeReferences(doc._id);
        if (refs.total > 0) {
            return res.status(409).json({
                success: false,
                message: `Cannot delete "${doc.label}" — it is still referenced by ${describeRefs(refs)}. Repoint or remove them first.`,
                data: refs,
            });
        }

        await LetterType.findByIdAndDelete(letterTypeID);

        logAction(req, 'DELETE', 'LetterType', letterTypeID, 'LetterType', doc, null,
            `Letter type deleted: ${doc.label}`);

        return res.status(200).json({
            success: true,
            message: 'Letter type deleted successfully',
            data: { _id: letterTypeID },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── CLONE SYSTEM DEFAULT → ORG ───────────────────────────────────────────────
/**
 * POST /api/v1/letter-type/clone/:letterTypeID
 *
 * The sanctioned way to "edit" a system default: copy it into the caller's org and edit
 * the copy. The clone starts a FRESH numbering series (counter 0, counterCycle '') — it
 * must never inherit the shared row's allocator state — and a CLEARED
 * `policy.autoTriggerEvent`, so the copy does not double-fire alongside its source.
 *
 * Body: { organizationID?, key?, label? }
 */
export const HandleCloneLetterType = async (req, res) => {
    try {
        const { letterTypeID } = req.params;
        if (!isValidId(letterTypeID)) return bad(res, 'Invalid letter type ID');

        const source = await LetterType.findById(letterTypeID).lean();
        if (!source) return res.status(404).json({ success: false, message: 'Letter type not found' });

        // Cloning an org row is allowed too (a "duplicate" action) — but only within scope.
        // A restricted system default (assignedOrganizationIDs) is cloneable only by an org
        // it was published to — otherwise clone would be a back door around the same check
        // HandleGetLetterType enforces on read.
        if (!source.isSystemDefault) {
            if (!(await guardOrgScope(req, res, source.organizationID))) return;
        } else {
            const denial = await assignedSystemDefaultDenial(req, source);
            if (denial) return res.status(403).json({ success: false, message: denial });
        }

        const orgId = resolveOrgId(req);
        if (!orgId) return bad(res, 'Organization ID is required');
        if (!(await guardOrgScope(req, res, orgId))) return;

        const key = str(req.body?.key || source.key).trim().toLowerCase();
        if (!TYPE_KEY_RE.test(key)) {
            return bad(res, 'key must be lowercase letters, digits and underscores, starting with a letter');
        }

        // A whitespace-only label collapses to '' after trim, the schema's `required` then
        // throws, and the caller got an opaque 500. Reject it here as the 400 it is.
        const label = str(req.body?.label || source.label).trim();
        if (!label) return bad(res, 'label cannot be empty');

        const existing = await LetterType.findOne({ organizationID: orgId, key }).select('_id label').lean();
        if (existing) {
            return bad(res, `Your organization already has a letter type with the key "${key}".`, {
                data: { letterTypeID: existing._id },
            });
        }

        const clone = await LetterType.create({
            key,
            label,
            description: source.description || '',
            organizationID: orgId,
            isSystemDefault: false,
            subjectType: source.subjectType,
            module: source.module,
            icon: source.icon,
            order: source.order,
            promptFields: source.promptFields || [],
            // Deliberate: copy the SHAPE of the series, never its live position.
            numbering: {
                enabled: source.numbering?.enabled ?? true,
                pattern: source.numbering?.pattern ?? '{PREFIX}/{FY}/{SEQ}',
                prefix: source.numbering?.prefix ?? '',
                padding: source.numbering?.padding ?? 4,
                resetCycle: source.numbering?.resetCycle ?? 'fy',
                counter: 0,
                counterCycle: '',
            },
            policy: {
                ...(source.policy || {}),
                // NEVER inherit the auto-trigger. Both rows would then fire on the same
                // event (e.g. `employee_confirmed`) and the employee receives TWO letters.
                // The operator re-enables it deliberately on whichever row should own it.
                autoTriggerEvent: '',
                // Same reasoning for the NAMED approver: the person named on the source
                // row is an HR of the source org, and a clone can land in a different org
                // in the group. Carrying the name over would route a subsidiary's letters
                // to a stranger — or, once that person is gone, to nobody at all. The copy
                // starts on permission-based approval and the operator names their own.
                approverMode: 'permission',
                approverUserID: null,
                approverUserType: '',
            },
            active: true,
            createdBy: currentUserId(req),
            updatedBy: currentUserId(req),
        });

        logAction(req, 'CREATE', 'LetterType', clone._id, 'LetterType', null, clone.toObject(),
            `Letter type cloned from ${source.isSystemDefault ? 'system default' : 'organization type'}: ${clone.label}`);

        return res.status(201).json({
            success: true,
            message: 'Letter type cloned to your organization',
            data: clone,
        });
    } catch (error) {
        if (error?.code === 11000) {
            return bad(res, 'A letter type with this key already exists in this organization');
        }
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── WHO CAN APPROVE THIS ORG'S LETTERS ───────────────────────────────────────
/**
 * GET /api/v1/letter-type/approver-candidates?organizationID=<org>
 *
 * THE SET IS DERIVED FROM THE AUTHORITY CHECK, NOT GUESSED.
 *
 * Approving runs `guardOrgScope(caller, letter.organizationID)`, which passes only when
 *
 *      letterOrg ∈ { callerOrg } ∪ descendants(callerOrg)
 *
 * and that is the same statement as
 *
 *      callerOrg ∈ { letterOrg } ∪ ANCESTORS(letterOrg)
 *
 * So the people who can actually action a letter belonging to org X are the HR users of X
 * and of X's ancestors — its parent company and further up the group. That is exactly what
 * this returns.
 *
 * TWO WAYS TO GET THIS WRONG, both of which produce a letter NOBODY can approve:
 *
 *  • Offering only X's own HR. Real data: PERFEITA BOTANICS has 19 employees and ZERO HR
 *    users of its own — its group parent Kanpeki Group holds them. An own-org-only picker
 *    is EMPTY there, so the whole named-approver feature is unusable for that company.
 *    Group structures where one shared-services HR covers several subsidiaries are the
 *    normal case here, not the exception.
 *  • Offering DESCENDANTS as well (which is what the reporting-manager picker does, and
 *    the tempting symmetry). A subsidiary's HR named on the PARENT's letter would be
 *    notified, would see it in their inbox, and would then be refused by `guardOrgScope`
 *    with a 403 — because the parent org is their ancestor, not their descendant. The
 *    letter would sit pending forever.
 *
 * Note the asymmetry with the `employee` prompt field, which DOES permit the whole tree
 * (utils/letterScope + validateEmployeeAnswers): naming someone on a letter and being able
 * to act on it are different powers, so they get different sets.
 */
export const HandleGetApproverCandidates = async (req, res) => {
    try {
        const orgId = resolveOrgId(req);
        if (!orgId) return bad(res, 'An organizationID is required to work out who can approve');
        if (!isValidId(orgId)) return bad(res, 'Invalid organization ID');
        // The caller may only ask about an org they can act on.
        if (!(await guardOrgScope(req, res, orgId))) return;

        const { fetchAncestorOrganizationIds } = await import('../utils/hierarchy.js');
        const { HumanResources } = await import('../models/HR.model.js');
        const { Organization } = await import('../models/Organization.model.js');

        const ancestors = await fetchAncestorOrganizationIds(orgId);
        const eligibleOrgIds = [String(orgId), ...ancestors.map(String)];

        const [people, orgs] = await Promise.all([
            HumanResources.find({ organizationID: { $in: eligibleOrgIds } })
                .select('firstname lastname email organizationID').sort({ firstname: 1 }).lean(),
            Organization.find({ _id: { $in: eligibleOrgIds } }).select('name').lean(),
        ]);
        const orgName = new Map(orgs.map(o => [String(o._id), o.name]));

        return res.status(200).json({
            success: true,
            message: 'Approver candidates fetched successfully',
            data: people.map(p => ({
                _id: p._id,
                name: `${str(p.firstname)} ${str(p.lastname)}`.trim() || str(p.email) || String(p._id),
                email: str(p.email),
                organizationID: p.organizationID,
                organizationName: orgName.get(String(p.organizationID)) || '',
                // True when this person sits ABOVE the letter's org, so the UI can say
                // "Kanpeki Group" next to them instead of silently listing an outsider.
                isFromParent: String(p.organizationID) !== String(orgId),
            })),
            type: 'LetterApproverCandidates',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── OPTIONS / ENUM REGISTRY ──────────────────────────────────────────────────
/**
 * GET /api/v1/letter-type/meta/coverage
 *
 * WHICH COMPANY HAS WHICH LETTER TYPES — the whole group in one answer.
 *
 * WHY THIS EXISTS. Letter types are per-company data, and since the shipped catalog was
 * removed (Docs/LETTERS_HOW_IT_WORKS.md §0) they are the FIRST thing a company sets up
 * rather than something it inherits. For a group that means a real question with no way to
 * answer it: "PPT issues an offer letter and a relieving letter, Packmen also does
 * terminations, Indebo has nothing set up yet" was six visits to the same page with the
 * company picker changed each time, and nothing to compare the six answers against.
 *
 * ONE REQUEST, NOT N. The retired gallery answered its cross-company question by firing one
 * request per child org and capping at twelve — recorded at the time as a known limitation.
 * This does it in three queries total regardless of group size, because the question is
 * naturally set-shaped: every org in scope, every letter type belonging to any of them,
 * every published design belonging to any of them.
 *
 * INHERITANCE IS PART OF THE ANSWER, not a footnote. A child company with no letter types
 * of its own can still issue its parent's, so a matrix that showed only own-rows would
 * report "nothing set up" for a company that issues letters every day. Each cell says which
 * it is (`own` / `inherited`), because the two need different actions: an own type is edited
 * here, an inherited one is customised by cloning.
 */
export const HandleLetterTypeCoverage = async (req, res) => {
    try {
        // The caller's whole world: own org tree ∪ any granted scope. Same resolver the
        // list endpoints use, so this can never show a company the caller cannot open.
        const scopedIds = [...(await resolveScopedOrgIds(req))];
        if (!scopedIds.length && !isSuperAdmin(req)) {
            return bad(res, 'Organization ID is required');
        }

        // A super-admin has no org of their own; narrowing to a requested org keeps the
        // response finite for a deployment with many tenants.
        const requested = req.query.organizationID;
        if (requested) {
            if (!(await guardOrgScope(req, res, requested))) return;
        }

        const orgFilter = requested
            ? { $or: [{ _id: requested }, { parentOrganization: requested }] }
            : scopedIds.length
                ? { _id: { $in: scopedIds } }
                // The only way to reach this branch with an empty scopedIds is a super-admin
                // (the guard above already rejected everyone else) — show every tenant, same as
                // HandleAllLetterTypes' cross-tenant branch does for the identical caller/case.
                // Without this, a super-admin viewing "All organizations" always queried
                // `_id: { $in: [] }`, which matches zero orgs and renders as "no letter types
                // exist anywhere" regardless of how many actually do.
                : {};

        const orgs = await Organization.find(orgFilter)
            .select('name parentOrganization')
            .sort({ name: 1 })
            .lean();
        if (!orgs.length) return res.status(200).json({ success: true, message: 'No organizations in scope', data: { organizations: [], letterTypes: [] } });

        const orgIds = orgs.map(o => o._id);

        // Every letter type OWNED by any org in view, plus every published block design.
        // Two queries, not two per org.
        const [types, designs] = await Promise.all([
            LetterType.find({ organizationID: { $in: orgIds } })
                .select('key label icon subjectType active organizationID')
                .lean(),
            Template.find({
                authoringMode: 'blocks',
                status: 'published',
                letterTypeID: { $ne: null },
                organizationID: { $in: orgIds },
            }).select('letterTypeID organizationID').lean(),
        ]);

        const designedTypeIds = new Set(designs.map(d => String(d.letterTypeID)));

        // Ancestors are resolved per org rather than assumed to be inside `orgs`: a child
        // company can sit in scope while its parent does not (a scope grant on the child
        // alone), and its inherited types would otherwise vanish from the matrix.
        const ancestorsByOrg = new Map();
        await Promise.all(orgs.map(async (o) => {
            ancestorsByOrg.set(String(o._id), (await resolveLetterScopeOrgIds(o._id)).map(String));
        }));

        const typesByOrg = new Map();
        for (const t of types) {
            const k = String(t.organizationID);
            if (!typesByOrg.has(k)) typesByOrg.set(k, []);
            typesByOrg.get(k).push(t);
        }

        // The column set: every distinct letter-type KEY anywhere in view. Keyed on `key`,
        // not `_id`, because two companies writing their own "Offer Letter" hold two rows
        // that are the same COLUMN — keying on _id would draw a diagonal matrix where every
        // company has its own column and nothing lines up.
        const columns = new Map();
        for (const t of types) {
            if (!columns.has(t.key)) columns.set(t.key, { key: t.key, label: t.label, icon: t.icon || '', subjectType: t.subjectType });
        }

        const rows = orgs.map((o) => {
            const id = String(o._id);
            const ancestors = ancestorsByOrg.get(id) || [];
            const own = typesByOrg.get(id) || [];
            const ownKeys = new Set(own.map(t => t.key));

            const cells = {};
            for (const t of own) {
                cells[t.key] = {
                    source: 'own',
                    active: t.active !== false,
                    // "Has a letter type" and "can actually issue it" are different facts,
                    // and only the second one matters on the day someone needs the letter.
                    ready: designedTypeIds.has(String(t._id)),
                };
            }
            // Inherited: any type owned by an ancestor whose key this org has not overridden.
            for (const ancestorId of ancestors) {
                if (ancestorId === id) continue;
                for (const t of (typesByOrg.get(ancestorId) || [])) {
                    if (ownKeys.has(t.key) || cells[t.key]) continue;
                    cells[t.key] = {
                        source: 'inherited',
                        from: ancestorId,
                        active: t.active !== false,
                        ready: designedTypeIds.has(String(t._id)),
                    };
                }
            }

            const list = Object.values(cells);
            return {
                organizationID: id,
                name: o.name,
                parentOrganization: o.parentOrganization ? String(o.parentOrganization) : null,
                cells,
                counts: {
                    total: list.length,
                    own: list.filter(c => c.source === 'own').length,
                    inherited: list.filter(c => c.source === 'inherited').length,
                    ready: list.filter(c => c.ready).length,
                },
            };
        });

        return res.status(200).json({
            success: true,
            message: 'Letter type coverage fetched successfully',
            data: {
                organizations: rows,
                // Sorted by how widely used a letter is, so the columns everyone shares sit
                // on the left and the one-company exceptions on the right — which is the
                // shape that makes an outlier visible at a glance.
                letterTypes: [...columns.values()].sort((a, b) => {
                    const used = (k) => rows.filter(r => r.cells[k]).length;
                    return used(b.key) - used(a.key) || String(a.label).localeCompare(String(b.label));
                }),
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

/**
 * GET /api/v1/letter-type/meta/auto-values?organizationID=
 *
 * WHAT THE ISSUE FORM WILL FILL IN BY ITSELF, for this company.
 *
 * A prompt field carrying an `autoSource` is answered from configuration the company
 * already maintains — working hours, the weekly off — rather than typed. The issue form
 * needs those resolved values BEFORE anything is issued for two reasons, and neither is
 * cosmetic: it has to show the term the letter will actually state (a read-only preview of
 * a binding clause), and it has to say WHERE the value came from, because an inherited
 * value presented as the child's own is exactly how a group setting gets mistaken for a
 * company-specific one.
 *
 * Behind readAuth, the same gate as the letter-type list this pairs with. It discloses one
 * company's working-hours policy and nothing about any person.
 */
export const HandleGetPromptAutoValues = async (req, res) => {
    try {
        const orgId = resolveOrgId(req);
        if (!orgId) return bad(res, 'Organization ID is required');
        if (!(await guardOrgScope(req, res, orgId))) return;

        const { values, source } = await resolveAutoSourceValues(orgId);

        return res.status(200).json({
            success: true,
            message: 'Auto-resolved prompt values fetched successfully',
            data: {
                organizationID: String(orgId),
                values,
                source,
                // The wording each token shows as its origin ("From Working Hours"), served
                // rather than restated in the frontend — same no-hardcoding rule as the
                // enums below.
                labels: Object.fromEntries(
                    Object.entries(AUTO_SOURCES).map(([token, def]) => [token, def.label]),
                ),
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

/**
 * GET /api/v1/letter-type/meta/options
 * Serves the enums so the frontend never hardcodes them (repo rule: no hardcoding).
 */
export const HandleGetLetterTypeOptions = async (_req, res) => {
    return res.status(200).json({
        success: true,
        message: 'Letter type options fetched successfully',
        data: {
            subjectTypes: LETTER_SUBJECT_TYPES,
            modules: LETTER_MODULES,
            triggerEvents: LETTER_TRIGGER_EVENTS,
            // The events WITH their business wording and the kind of person each is about.
            // `triggerEvents` above is a list of dotted identifiers, which meant every
            // consumer had to carry its own hand-written label map — and the one in
            // LetterPolicyDialog drifted exactly as you would expect: it still offered the
            // retired `payroll.processed` and had no wording at all for events added later,
            // so those rendered to a business user as `probation.due`. Serving the catalog
            // makes the labels impossible to drift, and `subjectType` lets a caller stop
            // offering an event that letter could never be issued by.
            triggerCatalog: LETTER_TRIGGER_CATALOG.map(e => ({
                event: e.event,
                label: e.label,
                description: e.description,
                origin: e.origin,
                subjectType: e.subjectType,
            })),
            promptFieldTypes: PROMPT_FIELD_TYPES,
            // What a prompt field can RESOLVE from instead of asking again (working hours,
            // weekly off) — served so the promptFields editor's autoSource picker never
            // hardcodes the token list (config/letterAutoSources.js is the one source).
            autoSourceCatalog: AUTO_SOURCE_TOKENS.map((token) => ({ token, label: AUTO_SOURCES[token]?.label || token })),
            numberingResetCycles: NUMBERING_RESET_CYCLES,
            approverModes: LETTER_APPROVER_MODES,
            approverUserTypes: LETTER_APPROVER_USER_TYPES,
            vaultDocTypes: EMPLOYEE_DOCUMENT_TYPES,
            numberingTokens: ['{PREFIX}', '{FY}', '{YYYY}', '{MM}', '{SEQ}'],
        },
    });
};
