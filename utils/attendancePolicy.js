import { Department } from "../models/Department.model.js";
import { Designation } from "../models/Designation.model.js";
import { Organization } from "../models/Organization.model.js";
import { resolveAssignment } from "./assignmentResolver.js";
import {
    PUNCH_MODE_BIOMETRIC,
    PUNCH_MODE_APP,
    PUNCH_MODE_BOTH,
    PUNCH_MODE_INHERIT,
    DEFAULT_PUNCH_MODE,
    WORK_LOCATION_MODE_FIELD,
    DEFAULT_WORK_LOCATION_MODE,
} from "../config/enums.js";

// ─── ATTENDANCE POLICY RESOLUTION ───────────────────────────────────────────
//
// Single source of truth for both attendance axes (see config/enums.js for what
// `attendanceMode` vs `punchMode` mean — they are orthogonal and easy to confuse).
//
// This lives in utils/ rather than Attendance.controller.js specifically so the
// login controllers can import it without pulling in the whole attendance
// controller, which would be a circular import.

// ── Channel predicates ──────────────────────────────────────────────────────
// Kept as functions rather than inline comparisons so adding a future channel is
// a one-file change.

/** May this employee punch from the mobile app / web dashboard? */
export const isAppPunchAllowed = (punchMode) => punchMode !== PUNCH_MODE_BIOMETRIC;

/** May a physical biometric device create a punch for this employee? */
export const isBiometricPunchAllowed = (punchMode) => punchMode !== PUNCH_MODE_APP;

/** Refusal shown to the employee when the app channel is closed for them. */
export const APP_PUNCH_BLOCKED_MESSAGE =
    "Your attendance is recorded on the biometric device. Please punch at the device — app check-in is not enabled for you.";

// Normalise a possibly-populated ref (login populates organizationID) to a plain id.
const toId = (v) => (v && typeof v === "object" && v._id ? v._id : v);

/**
 * Normalise a punchMode cell from an Excel import / bulk row to a storable value.
 *
 * Import cells are untrusted and messy: blank, " biometric ", "Device", "Inherit". Anything
 * unrecognised resolves to 'Inherit' rather than erroring, because 'Inherit' is the
 * no-op — it defers up the cascade and changes nothing. Failing the other way (guessing
 * "Biometric") would leave a whole imported department unable to punch at all.
 *
 * Used by the Department/Designation bulk-create + Excel-import paths.
 */
export const normalizePunchModeCell = (raw) => {
    const v = String(raw ?? "").trim().toLowerCase();
    if (!v) return PUNCH_MODE_INHERIT;
    if (["biometric", "device", "machine", "fingerprint"].includes(v)) return PUNCH_MODE_BIOMETRIC;
    if (["app", "mobile", "web"].includes(v)) return PUNCH_MODE_APP;
    if (["both", "any"].includes(v)) return PUNCH_MODE_BOTH;
    return PUNCH_MODE_INHERIT;
};

/**
 * Resolve BOTH mode axes plus the selfie requirement in a SINGLE pass.
 *
 * Cascades (each level's 'Inherit'/null defers to the next):
 *   punchMode      Employee.punchModeOverride → Designation → Department → Org → "Both"
 *   attendanceMode Employee.attendanceModeOverride → Department → "Office"
 *   photoRequired  Designation → Department → Org(photoRequired + photoRequiredFor) → false
 *
 * `employee` needs only these five fields — any caller using a narrow .select()
 * projection MUST include them:
 *   designation, department, organizationID, attendanceModeOverride, punchModeOverride
 */
export const resolveAttendancePolicy = async (employee) => {
    const orgID = toId(employee?.organizationID);

    const [desig, dept, org] = await Promise.all([
        employee?.designation
            ? Designation.findById(toId(employee.designation), "photoRequired punchMode").lean()
            : null,
        employee?.department
            ? Department.findById(toId(employee.department), "photoRequired punchMode attendanceMode").lean()
            : null,
        orgID ? Organization.getCachedById(orgID) : null,
    ]);

    // ── attendanceMode: Employee override → Department → Office ──────────────
    const attendanceMode =
        employee?.attendanceModeOverride || dept?.attendanceMode || DEFAULT_WORK_LOCATION_MODE;

    // ── punchMode: Employee → Designation → Department → Org → Both ──────────
    let punchMode = employee?.punchModeOverride || null;
    if (!punchMode && desig?.punchMode && desig.punchMode !== PUNCH_MODE_INHERIT) {
        punchMode = desig.punchMode;
    }
    if (!punchMode && dept?.punchMode && dept.punchMode !== PUNCH_MODE_INHERIT) {
        punchMode = dept.punchMode;
    }
    if (!punchMode) punchMode = org?.attendanceConfig?.punchMode || DEFAULT_PUNCH_MODE;

    // ── photoRequired: Designation → Department → Org → false ────────────────
    // Semantics unchanged from the old controller-local helper; it just reads the
    // same three documents this function already fetched instead of re-querying.
    let photoRequired;
    if (desig?.photoRequired === "Required") photoRequired = true;
    else if (desig?.photoRequired === "NotRequired") photoRequired = false;
    else if (dept?.photoRequired === "Required") photoRequired = true;
    else if (dept?.photoRequired === "NotRequired") photoRequired = false;
    else if (!org?.attendanceConfig?.photoRequired) photoRequired = false;
    else {
        const mode = org.attendanceConfig.photoRequiredFor || "FieldOnly";
        if (mode === "Always") photoRequired = true;
        else if (mode === "FieldOnly") photoRequired = attendanceMode === WORK_LOCATION_MODE_FIELD;
        else photoRequired = false;
    }

    return { attendanceMode, punchMode, photoRequired, org };
};

// ── Geofence anchor (deputation-aware) ──────────────────────────────────────
//
// The fields of `attendanceConfig` that belong to the WORKPLACE rather than to the
// employer. DEPUTATION.md §3 gives the attendance axis "geo-fence, shift, working
// hours" and nothing else — so only these follow `attendanceOrgID`, and the rest of
// the config (punchMode, photoRequired, selfieSource, biometric/geo-auto switches)
// stays on the employee's own org. That split is not a preference: it is exactly what
// the server already enforces at check-in, where `calculateDistanceStatus` and the
// `allowRemote` gate read `Organization.getCachedById(effectiveOrgID)` (the host)
// while `resolvePunchMode`/`resolvePhotoRequired` below read the employee's own org.
// Returning a different split here would put the client's pre-flight at odds with the
// server's own answer.
const GEOFENCE_CONFIG_KEYS = ["maxDistanceMeters", "allowRemote"];

/**
 * Which org's OFFICE LOCATION is this employee measured against on `date`, and with what
 * radius — i.e. the anchor a client draws "at office" vs "away from office" around.
 *
 * For an undeputed employee this is simply their own org. For a deputed one it is the
 * ATTENDANCE axis of the in-force deputation (`attendanceOwner`, default 'host'), because
 * they physically report to the host's premises. Measuring against `employee.organizationID`
 * instead marks a correctly-present deputed employee "away from office" every single day —
 * and since the home org is usually also the org paying them, it surfaces to the user as
 * "it is using the billing company's address".
 *
 * `location` and the geofence radius always come from the SAME org: a centre from one site
 * with a radius from another is not a geofence.
 *
 * @returns {Promise<{organizationID: string|null, organizationName: string|null,
 *                    location: Object|null, attendanceConfig: Object|null, isDeputed: boolean}>}
 */
export const resolveAttendanceGeoContext = async (employee, date = new Date()) => {
    const homeOrgID = toId(employee?.organizationID);
    // The login controllers hand us an already-populated org doc — reuse it rather than
    // spending a second read on the org we may well end up returning.
    const populatedHome =
        employee?.organizationID && typeof employee.organizationID === "object"
            && employee.organizationID.attendanceConfig !== undefined
            ? employee.organizationID
            : null;
    const homeOrg = populatedHome || (homeOrgID ? await Organization.getCachedById(homeOrgID) : null);

    const homeContext = {
        organizationID: homeOrgID ? String(homeOrgID) : null,
        organizationName: homeOrg?.name || null,
        location: homeOrg?.location || null,
        attendanceConfig: homeOrg?.attendanceConfig || null,
        isDeputed: false,
    };
    if (!homeOrgID) return homeContext;

    const { attendanceOrgID, isDeputed } = (await resolveAssignment(employee, date)) || {};
    if (!attendanceOrgID || String(attendanceOrgID) === String(homeOrgID)) {
        return { ...homeContext, isDeputed: !!isDeputed };
    }

    const hostOrg = await Organization.getCachedById(attendanceOrgID);
    // Host unreadable (deleted org, cross-tenant id) — the home anchor is wrong, but it is
    // the only one we actually have. Falling back beats returning a null centre, which the
    // client would render as "distance unknown" on every punch.
    if (!hostOrg) return { ...homeContext, isDeputed: !!isDeputed };

    const attendanceConfig = { ...(homeOrg?.attendanceConfig?.toObject?.() || homeOrg?.attendanceConfig || {}) };
    const hostConfig = hostOrg.attendanceConfig || {};
    for (const key of GEOFENCE_CONFIG_KEYS) {
        if (hostConfig[key] !== undefined) attendanceConfig[key] = hostConfig[key];
    }

    return {
        organizationID: String(attendanceOrgID),
        organizationName: hostOrg.name || null,
        location: hostOrg.location || null,
        attendanceConfig,
        isDeputed: true,
    };
};

// ── Single-axis convenience wrappers ────────────────────────────────────────
// Prefer resolveAttendancePolicy() when you need more than one axis — it reads
// the designation/department/org once instead of once per wrapper.

export const determineAttendanceMode = async (employee) =>
    (await resolveAttendancePolicy(employee)).attendanceMode;

export const resolvePunchMode = async (employee) =>
    (await resolveAttendancePolicy(employee)).punchMode;

// The old controller-local helper took an already-resolved attendanceMode as a 2nd
// argument; every call site passed exactly what determineAttendanceMode() had just
// returned, so the cascade now derives it internally and the parameter is gone.
export const resolvePhotoRequired = async (employee) =>
    (await resolveAttendancePolicy(employee)).photoRequired;
