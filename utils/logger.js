import mongoose from "mongoose";
import { Log } from "../models/Log.model.js";
import { SalaryLog } from "../models/SalaryLog.model.js";
import { Organization } from "../models/Organization.model.js";
import { getModel } from "./modelRegistry.js";
import { getModuleToggle } from "./orgFeatureToggles.js";

// Per-org audit gate. An org can opt out of general audit logging via
// featuresConfig.moduleToggles.auditEnabled (set per-org / by its Plan at onboard;
// featuresConfig.auditEnabled is the pre-migration legacy fallback — see
// utils/orgFeatureToggles.js). Returns true only on an EXPLICIT opt-out — orgs
// with neither set (legacy docs) keep auditing. Uses Organization.getCachedById
// (60-min memoryCache) so the hot logAction path doesn't hit the DB on every call;
// the org cache is cleared on any org update, so toggles take effect promptly.
const isAuditDisabledForOrg = async (organizationID) => {
    if (!organizationID) return false;
    try {
        const org = await Organization.getCachedById(organizationID);
        return !getModuleToggle(org, 'auditEnabled', { legacyPath: 'featuresConfig.auditEnabled', defaultOn: true });
    } catch {
        return false; // never let a gate lookup failure suppress audit
    }
};

// Fields whose values must NEVER be persisted at all — credentials.
// Stored lowercase; compared against key.toLowerCase().
const SENSITIVE_FIELDS = new Set([
    "password", "verificationtoken", "verificationtokenexpires",
    "resetpasswordtoken", "resetpasswordexpires",
    "resetpasswordotp", "resetpasswordotpexpires",
]);

// Fields whose values should be masked (last 4 chars only) — PII identifiers.
// Audit still records that the field changed, but raw value is not stored.
const MASKED_FIELDS = new Set([
    "aadhaar", "aadhaarnumber", "aadharnumber",
    "pan", "pannumber", "pancard",
    "bankaccountno", "bankaccountnumber", "accountnumber",
]);

// Internal/meta fields the diff should never surface
const IGNORED_FIELDS = new Set(["_id", "__v", "createdAt", "updatedAt", "organizationID"]);

// Maps field name (lowercased, underscores stripped) → Mongoose model name.
// Used to resolve raw ObjectIds to human-readable names in the diff.
const REF_FIELD_MODELS = {
    department:           "Department",
    departmentid:         "Department",
    designation:          "Designation",
    designationid:        "Designation",
    reportingmanager:     "Employee",
    reportingmanagerid:   "Employee",
    leavetype:            "LeaveType",
    leavetypeid:          "LeaveType",
    shift:                "Shift",
    shiftid:              "Shift",
    organization:         "Organization",
    organizationid:       "Organization",
    salarystructure:      "SalaryStructure",
    salarystructureid:    "SalaryStructure",
    team:                 "Team",
    teamid:               "Team",
    policy:               "Policy",
    policyid:             "Policy",
    employee:             "Employee",
    employeeid:           "Employee",
};

const _isObjectId = (v) =>
    (v && typeof v === "object" && typeof v.toHexString === "function") ||
    (typeof v === "string" && /^[a-f\d]{24}$/i.test(v));

// Resolve a field value to a human-readable string.
// For populated objects: extract name/firstname+lastname/title.
// For raw ObjectIds on known reference fields: single DB lookup → name.
// Everything else: returned as-is.
const resolveLabel = async (val, fieldKey) => {
    if (val === null || val === undefined) return val;

    if (Array.isArray(val)) {
        return Promise.all(val.map(item => resolveLabel(item, fieldKey)));
    }

    if (val && typeof val === "object" && !_isObjectId(val)) {
        // Populated Mongoose sub-doc or plain object
        if (val.name) return val.name;
        if (val.firstname || val.lastname) return `${val.firstname || ""} ${val.lastname || ""}`.trim();
        if (val.title) return val.title;
        // Has _id but no label field — try model lookup
        if (val._id) {
            const model = REF_FIELD_MODELS[fieldKey];
            if (model) {
                try {
                    const doc = await getModel(model).findById(val._id)
                        .select("name firstname lastname title").lean();
                    if (doc) return doc.name
                        || (doc.firstname ? `${doc.firstname} ${doc.lastname || ""}`.trim() : null)
                        || String(val._id);
                } catch { /* swallow */ }
            }
            return String(val._id);
        }
        return val;
    }

    if (_isObjectId(val)) {
        const model = REF_FIELD_MODELS[fieldKey];
        if (model) {
            try {
                const doc = await getModel(model).findById(val)
                    .select("name firstname lastname title").lean();
                if (doc) return doc.name
                    || (doc.firstname ? `${doc.firstname} ${doc.lastname || ""}`.trim() : null)
                    || String(val);
            } catch { /* model not registered yet or DB error — fall through */ }
        }
        return typeof val === "object" ? val.toString() : val;
    }

    return val;
};

// Hard cap on changes[] length — prevents bulk ops from creating multi-MB log docs
const MAX_CHANGES = 50;

// Mask a value to last-4 (or "***" if too short / non-string)
const maskValue = (v) => {
    if (v === undefined || v === null) return v;
    const s = String(v);
    return s.length > 4 ? `***${s.slice(-4)}` : "***";
};

// Pull a human-readable label from the target document, if available.
// Tries common HRMS fields in priority order — no DB lookup, no caller change needed.
const extractTargetName = (newPlain, oldPlain) => {
    const src = Object.keys(newPlain).length ? newPlain : oldPlain;
    if (!src || typeof src !== "object") return null;
    if (src.name) return String(src.name);
    if (src.title) return String(src.title);
    const fn = src.firstname || src.firstName;
    const ln = src.lastname  || src.lastName;
    if (fn || ln) return `${fn || ""} ${ln || ""}`.trim();
    if (src.empCode) return String(src.empCode);
    return null;
};

// Convert a value to a stable form for equality comparison
const normalizeForCompare = (v) => {
    if (v === undefined || v === null) return v;
    if (v instanceof Date) return v.toISOString();
    if (typeof v === "object") {
        // ObjectId / Buffer / etc. expose toHexString or _bsontype
        if (typeof v.toHexString === "function") return v.toHexString();
        if (v._bsontype) return v.toString();
        try { return JSON.stringify(v); } catch { return String(v); }
    }
    return v;
};

// Convert Mongoose docs / nullish input to plain objects for diffing
const toPlain = (v) => {
    if (!v || typeof v !== "object") return {};
    if (typeof v.toObject === "function") return v.toObject();
    return v;
};

/**
 * Extracts the real client IP from the request, handling proxies.
 */
const getIp = (req) => {
    const forwarded = req.headers?.["x-forwarded-for"];
    if (forwarded) return forwarded.split(",")[0].trim();
    return req.socket?.remoteAddress || req.ip || null;
};

/**
 * logAction — Fire-and-forget audit log writer.
 *
 * @param {Object}  req         Express request object
 * @param {String}  action      Action type (CREATE, UPDATE, LOGIN, …)
 * @param {String}  module      Module name (Employee, Authentication, …)
 * @param {*}       targetId    ID of the modified document (null for bulk/auth events)
 * @param {String}  targetModel Mongoose model name of the target
 * @param {Object}  oldData     Previous state (for UPDATE diff)
 * @param {Object}  newData     New state (for UPDATE diff)
 * @param {String}  description Human-readable description
 * @param {Object}  overrides   Optional — override any extracted value:
 *                              { organizationID, performedBy, performedByName, role, outcome, ipAddress, userAgent,
 *                                allowNoOrg }
 *                              `allowNoOrg: true` — write the entry even when no organizationID resolves at all
 *                              (e.g. an Admin action that genuinely spans every tenant, like exporting every
 *                              organization's data at once — there is no single org to attribute it to). Without
 *                              this, such an event is silently dropped by the no-org guard below along with every
 *                              other org-less non-Authentication call, which is the right default for a normal
 *                              per-org action missing its org by mistake but wrong for one that's deliberately
 *                              cross-org.
 */
export const logAction = (
    req,
    action,
    module,
    targetId,
    targetModel,
    oldData = {},
    newData = {},
    description = "",
    overrides = {}
) => {
    // Fire and forget — never block the response
    setImmediate(async () => {
        try {
            const organizationID =
                overrides.organizationID ??
                req.ORGID ??
                (oldData && oldData.organizationID) ??
                (newData && newData.organizationID) ??
                null;

            // Only skip logging if orgID is absent AND this is NOT an auth event AND the
            // caller hasn't explicitly said a missing org is expected here (allowNoOrg —
            // see the JSDoc above). Note: overrides.organizationID is already folded into
            // `organizationID` above, so this is the ONLY remaining escape hatch for a
            // genuinely org-less-by-design event.
            if (!organizationID && module !== "Authentication" && !overrides.allowNoOrg) {
                return;
            }

            // Per-org audit opt-out — if this org has audit disabled, don't write the entry.
            // (Auth events with no org still log, e.g. failed logins.)
            if (organizationID && await isAuditDisabledForOrg(organizationID)) {
                return;
            }

            const performedBy =
                overrides.performedBy ??
                req.user?._id ??
                req.AdminId ??
                req.HRid ??
                req.EMid ??
                null;

            const role =
                overrides.role ??
                req.Role ??
                (req.AdminId ? "Admin" : req.HRid ? "HR" : "Employee");

            // Best-effort name from request context or provided override.
            // The HR/Admin/Employee auth middlewares only decode the JWT into
            // req.HRid/req.AdminId/req.EMid — none of them attach a full req.user —
            // so without this fallback performedByName is null on nearly every call.
            // Safe to do here: logAction already runs fire-and-forget via setImmediate,
            // so one extra lean() lookup never adds latency to the actual response.
            let performedByName =
                overrides.performedByName ??
                (req.user
                    ? `${req.user.firstname || ""}${req.user.lastname ? " " + req.user.lastname : ""}`.trim() || null
                    : null);

            if (!performedByName && performedBy) {
                try {
                    const actorModel = req.AdminId ? "Admin" : req.HRid ? "HumanResources" : req.EMid ? "Employee" : null;
                    if (actorModel) {
                        const actor = await getModel(actorModel).findById(performedBy).select("firstname lastname name").lean();
                        if (actor) performedByName = actor.name || `${actor.firstname || ""} ${actor.lastname || ""}`.trim() || null;
                    }
                } catch { /* best-effort — leave null */ }
            }

            // Snapshot actor email — survives later user deletion/rename
            const performedByEmail =
                overrides.performedByEmail ??
                req.user?.email ??
                null;

            const ipAddress = overrides.ipAddress ?? getIp(req);
            const userAgent = overrides.userAgent ?? (req.headers?.["user-agent"] || null);
            const outcome = overrides.outcome ?? "success";

            // Build field-level diff whenever either side carries data.
            // CREATE → oldVal undefined, newVal set. DELETE → reverse.
            // UPDATE/APPROVE/REJECT/etc. → real diff. LOGIN with no data → empty.
            const changes = [];
            const oldPlain = toPlain(oldData);
            const newPlain = toPlain(newData);
            const allKeys = new Set([...Object.keys(oldPlain), ...Object.keys(newPlain)]);

            for (const key of allKeys) {
                const lower = key.toLowerCase();
                const fieldKey = lower.replace(/_/g, "");
                if (IGNORED_FIELDS.has(key) || SENSITIVE_FIELDS.has(lower)) continue;

                const val1 = oldPlain[key];
                const val2 = newPlain[key];

                if (normalizeForCompare(val1) === normalizeForCompare(val2)) continue;

                // Organization.featuresConfig carries the generic module on/off bucket
                // (moduleToggles — see utils/orgFeatureToggles.js). Decompose JUST that
                // sub-object into one changes[] entry per toggle instead of one opaque
                // whole-object blob, so "Letters & Documents: Yes → No" reads legibly
                // instead of two giant featuresConfig JSON dumps. Scoped narrowly to
                // Organization/featuresConfig so no other module/field's diff changes.
                if (targetModel === "Organization" && key === "featuresConfig") {
                    const oldToggles = (val1 && typeof val1 === "object" ? val1.moduleToggles : null) || {};
                    const newToggles = (val2 && typeof val2 === "object" ? val2.moduleToggles : null) || {};
                    const toggleKeys = new Set([...Object.keys(oldToggles), ...Object.keys(newToggles)]);
                    for (const tKey of toggleKeys) {
                        if (oldToggles[tKey] === newToggles[tKey]) continue;
                        changes.push({
                            field: tKey,
                            oldVal: oldToggles[tKey] ?? null,
                            newVal: newToggles[tKey] ?? null,
                        });
                    }
                    // Diff the REST of featuresConfig (recruitmentConfig, any still-present
                    // legacy fields) as before — only if something outside moduleToggles changed.
                    const restOld = { ...(val1 || {}) }; delete restOld.moduleToggles;
                    const restNew = { ...(val2 || {}) }; delete restNew.moduleToggles;
                    if (normalizeForCompare(restOld) !== normalizeForCompare(restNew)) {
                        changes.push({ field: key, oldVal: restOld, newVal: restNew });
                    }
                    continue;
                }

                // Organization.biometricConfig carries the webhook deviceKey (a live credential —
                // must never land in a log's `changes[]` in plaintext) and a `devices` array that's
                // mostly noise in a diff. Same decomposition approach as featuresConfig above:
                // one changes[] entry per real setting, deviceKey masked, devices summarized to a count.
                if (targetModel === "Organization" && key === "biometricConfig") {
                    const oldBio = (val1 && typeof val1 === "object") ? val1 : {};
                    const newBio = (val2 && typeof val2 === "object") ? val2 : {};
                    const bioKeys = new Set([...Object.keys(oldBio), ...Object.keys(newBio)]);
                    for (const bKey of bioKeys) {
                        const v1 = oldBio[bKey], v2 = newBio[bKey];
                        if (bKey === "devices") {
                            const n1 = (v1 || []).length, n2 = (v2 || []).length;
                            if (n1 === n2) continue;
                            changes.push({ field: "biometricConfig.devices", oldVal: `${n1} machine(s)`, newVal: `${n2} machine(s)` });
                            continue;
                        }
                        if (normalizeForCompare(v1) === normalizeForCompare(v2)) continue;
                        changes.push({
                            field: `biometricConfig.${bKey}`,
                            oldVal: bKey.toLowerCase() === "devicekey" ? maskValue(v1) : (v1 ?? null),
                            newVal: bKey.toLowerCase() === "devicekey" ? maskValue(v2) : (v2 ?? null),
                        });
                    }
                    continue;
                }

                if (MASKED_FIELDS.has(lower)) {
                    changes.push({ field: key, oldVal: maskValue(val1), newVal: maskValue(val2) });
                } else {
                    const [resolvedOld, resolvedNew] = await Promise.all([
                        resolveLabel(val1, fieldKey),
                        resolveLabel(val2, fieldKey),
                    ]);
                    changes.push({ field: key, oldVal: resolvedOld, newVal: resolvedNew });
                }
            }

            // Cap to keep bulk-op log docs sane; UI shows a "truncated" hint when set.
            let changesTruncated = false;
            if (changes.length > MAX_CHANGES) {
                changes.length = MAX_CHANGES;
                changesTruncated = true;
            }

            const targetName = overrides.targetName ?? extractTargetName(newPlain, oldPlain);

            await Log.create({
                organizationID: organizationID || undefined,
                timestamp: new Date(),
                action,
                module,
                targetId: targetId || undefined,
                targetModel,
                targetName: targetName || undefined,
                performedBy: performedBy || undefined,
                role,
                performedByName,
                performedByEmail: performedByEmail || undefined,
                ipAddress,
                userAgent,
                outcome,
                changes,
                changesTruncated,
                description,
            });

        } catch (error) {
            console.error("Logging Error (Background):", error.message);
        }
    });
};

/**
 * logSalaryAction — Dual-write salary audit logger.
 *
 * Writes to BOTH the general Log table (for unified audit trail)
 * AND the dedicated SalaryLog table (for focused salary/compensation audit).
 *
 * @param {Object}  req           Express request object
 * @param {String}  action        Action type for general Log (CREATE, UPDATE, DELETE, …)
 * @param {String}  module        Module for general Log ("Salary" | "Appraisal" | …)
 * @param {*}       targetId      Target document ID for general Log
 * @param {String}  targetModel   Target model name for general Log
 * @param {Object}  oldData       Previous state (for UPDATE diff in general Log)
 * @param {Object}  newData       New state (for UPDATE diff in general Log)
 * @param {String}  description   Human-readable description
 * @param {Object}  overrides     Optional overrides passed to general logAction
 * @param {Object}  salaryPayload Salary-specific fields for SalaryLog:
 *   {
 *     employeeID,
 *     salaryID,          // ref to Salary model (null for calculation/bonus events)
 *     eventType,         // SALARY_CREATED | SALARY_UPDATED | SALARY_DELETED |
 *                        // SALARY_CALCULATED | SALARY_REVISED |
 *                        // APPRAISAL_INCREMENT | BONUS_PAID
 *     source,            // 'Manual' | 'Appraisal' | 'Calculation' | 'System'
 *     sourceRef,         // ObjectId of triggering doc (appraisalId, etc.)
 *     sourceModel,       // 'Appraisal' | 'SalaryCalculation' | etc.
 *     oldBasicPay,
 *     newBasicPay,
 *     oldNetPay,
 *     newNetPay,
 *     incrementType,
 *     incrementValue,
 *     incrementAmount,
 *     bonusAmount,
 *     effectiveMonth,
 *     effectiveYear,
 *   }
 */
export const logSalaryAction = (
    req,
    action,
    module,
    targetId,
    targetModel,
    oldData = {},
    newData = {},
    description = "",
    overrides = {},
    salaryPayload = {}
) => {
    // Writes ONLY to SalaryLog.
    // Caller is responsible for also calling logAction() to write the general Log entry.
    setImmediate(async () => {
        try {
            const organizationID =
                overrides.organizationID ??
                req.ORGID ??
                (oldData && oldData.organizationID) ??
                (newData && newData.organizationID) ??
                null;

            if (!organizationID) return;

            const performedBy =
                overrides.performedBy ??
                req.user?._id ??
                req.AdminId ??
                req.HRid ??
                req.EMid ??
                null;

            const role =
                overrides.role ??
                req.Role ??
                (req.AdminId ? "Admin" : req.HRid ? "HR" : "Employee");

            const performedByName =
                overrides.performedByName ??
                (req.user
                    ? `${req.user.firstname || ""}${req.user.lastname ? " " + req.user.lastname : ""}`.trim() || null
                    : null);

            const ipAddress = overrides.ipAddress ?? getIp(req);

            await SalaryLog.create({
                organizationID,
                employeeID:      salaryPayload.employeeID      || undefined,
                salaryID:        salaryPayload.salaryID        || null,
                eventType:       salaryPayload.eventType,
                source:          salaryPayload.source          || "Manual",
                sourceRef:       salaryPayload.sourceRef       || null,
                sourceModel:     salaryPayload.sourceModel     || null,
                oldBasicPay:     salaryPayload.oldBasicPay     ?? null,
                newBasicPay:     salaryPayload.newBasicPay     ?? null,
                oldNetPay:       salaryPayload.oldNetPay       ?? null,
                newNetPay:       salaryPayload.newNetPay       ?? null,
                incrementType:   salaryPayload.incrementType   || null,
                incrementValue:  salaryPayload.incrementValue  ?? null,
                incrementAmount: salaryPayload.incrementAmount ?? null,
                bonusAmount:     salaryPayload.bonusAmount     ?? null,
                effectiveMonth:  salaryPayload.effectiveMonth  || null,
                effectiveYear:   salaryPayload.effectiveYear   || null,
                performedBy:     performedBy  || null,
                performedByName: performedByName || null,
                role,
                ipAddress:       ipAddress || null,
                description,
            });

        } catch (error) {
            console.error("SalaryLog Error (Background):", error.message);
        }
    });
};
