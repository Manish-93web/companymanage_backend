// Shared creator for the two org-hierarchy entities, Department and Designation.
// The four handlers (single + bulk × dept + desig) previously duplicated the same
// existence-check + parent-validation + field map. That now lives here once.
//
// The CALLER still owns the parts that genuinely differ between paths: code normalization
// (bulk uppercases/strips/truncates; single passes raw), the HTTP/response shape, and audit
// logging. This helper does the DB work only and never touches `res`.

import { validateParentEntity } from "./hierarchyHelpers.js"

// Import cells frequently carry stray/duplicate spaces ("  HR   Department "). Normalize
// so display names are clean and — crucially — so parent-by-NAME matching is forgiving:
//   normalizeName → trims + collapses internal whitespace (kept for the stored value)
//   normalizeKey  → normalizeName + lowercase (used as the match key on BOTH sides)
export const normalizeName = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
export const normalizeKey = (s) => normalizeName(s).toLowerCase();

// Model: the Department or Designation mongoose model.
// input: { name, description, code, organizationID, isSystemDefault?, parent?, extraFields? }
//   extraFields = optional model-specific fields the caller wants on the doc (e.g. Department's
//   attendanceMode/ot_enabled/leavePlanID). Core fields below always win over extraFields.
// cfg:   { parentField: "parentDepartment" | "parentDesignation", label: "Department" | "Designation" }
// session: pass for all-or-none bulk imports — threads through the existence check, parent
//   validation, and the create itself so a sibling row created earlier in the SAME uncommitted
//   transaction is visible (as a parent, or for the duplicate-name check).
// Returns { ok:true, entity } or { ok:false, message }.
export const createOrgEntity = async (Model, { name, description, code, organizationID, isSystemDefault = false, parent = null, extraFields = {} }, { parentField, label }, session = null) => {
    // Clean the incoming name (strip stray/duplicate spaces) so we never store " HR  Dept ".
    name = normalizeName(name);
    // Existence check — system defaults are unique by name; org entities are unique by name+org.
    const query = isSystemDefault ? { name, isSystemDefault: true } : { name, organizationID };
    const existing = await Model.findOne(query).session(session);
    if (existing) {
        return { ok: false, message: `${label} already exists${isSystemDefault ? '' : ' in this organization'}` };
    }

    // Parent must belong to the same org (or be a system default) — enforced by the shared validator.
    if (parent) {
        const targetOrg = isSystemDefault ? null : organizationID;
        const check = await validateParentEntity(Model, parent, targetOrg, null, parentField, label, session);
        if (!check.valid) return { ok: false, message: check.message };
    }

    const [entity] = await Model.create([{
        ...extraFields,
        name,
        description,
        code: code || '',
        organizationID: isSystemDefault ? null : organizationID,
        isSystemDefault: isSystemDefault || false,
        [parentField]: parent || null,
    }], { session });
    return { ok: true, entity };
};
