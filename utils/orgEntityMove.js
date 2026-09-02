/**
 * Moving a Department / Designation between organizations.
 *
 * Why this exists: a group of companies (e.g. "BiggPockets Group" with BPFPL and AASPL
 * under it) shares one set of departments and designations. They are usually created
 * inside the first entity that got onboarded, and then the second entity needs the same
 * list — duplicating them means duplicate reports, duplicate filters and two ids for
 * "Sales". Moving the master UP to the shared parent org is the correct fix.
 *
 * Why it used to be blocked: employees/salaries link to the master by ObjectId, so the
 * link itself survives a move — what breaks is VISIBILITY. Dept/Desig listing queries
 * (Department.controller.js HandleAllDepartments, and the same shape in Designation)
 * scope to `ancestors(org) ∪ descendants(org) ∪ system defaults`. Move a master to an org
 * outside that set for an employee who is using it and the employee's own department
 * silently disappears from every dropdown and filter.
 *
 * So the rule is exactly the listing rule, applied to every org that currently uses the
 * master: the destination must stay visible to all of them. Moving to a parent always
 * satisfies this; moving back down only does when nobody outside that branch is using it,
 * which is what makes the operation safely reversible.
 */
import { Organization } from "../models/Organization.model.js"
import { Employee } from "../models/Employee.model.js"
import { Salary } from "../models/Salary.model.js"
import { Leave } from "../models/Leave.model.js"
import { fetchAncestorOrganizationIds, fetchDescendantOrganizationIds } from "./hierarchy.js"

const idStr = (v) => (v == null ? "" : (v._id || v).toString())

/** Orgs that can see a master owned by `orgId` — mirrors the listing queries exactly. */
const visibilityScopeOf = async (orgId) => {
    const [ancestors, descendants] = await Promise.all([
        fetchAncestorOrganizationIds(orgId),
        fetchDescendantOrganizationIds(orgId),
    ])
    return new Set([idStr(orgId), ...ancestors.map(idStr), ...descendants.map(idStr)])
}

/**
 * Validates a requested org move for one Department/Designation.
 *
 * @param {Model}  Model        Department or Designation (tenant-bound model)
 * @param {Object} entity       the current document
 * @param {String} newOrgID     requested destination org
 * @param {Object} opts
 *   - parentField   "parentDepartment" | "parentDesignation"
 *   - employeeField "department" | "designation"  (the Employee field pointing here)
 *   - label         "Department" | "Designation"  (for messages)
 *   - allowedOrgs   Set of org ids the actor may act on, or null for Admin (no limit)
 * @returns {{ ok:false, message:String } | { ok:true, moved:false } |
 *           { ok:true, moved:true, newOrgID, childIDs:[ObjectId] }}
 */
export const validateOrgMove = async (Model, entity, newOrgID, {
    parentField,
    employeeField,
    label = "Department",
    allowedOrgs = null,
} = {}) => {
    const currentOrg = idStr(entity.organizationID)
    const target = idStr(newOrgID)

    if (!target || target === currentOrg) return { ok: true, moved: false }

    if (entity.isSystemDefault) {
        return { ok: false, message: `System-default ${label.toLowerCase()}s belong to no organization and cannot be moved` }
    }
    if (allowedOrgs && !allowedOrgs.has(target)) {
        return { ok: false, message: "Destination organization is outside your scope" }
    }

    const destination = await Organization.findById(target).select("_id name")
    if (!destination) return { ok: false, message: "Destination organization not found" }

    // A sub-entity must sit in the same org as its parent (validateParentEntity enforces
    // this on every create/update). Moving the child alone would break that invariant, so
    // the move has to start at the root — which carries its children along, below.
    if (entity[parentField]) {
        return { ok: false, message: `This is a sub-${label.toLowerCase()}. Move its parent ${label.toLowerCase()} instead — sub-entries follow their parent automatically.` }
    }

    // Every org already using this master (and its children) must still be able to see it.
    const children = await Model.find({ [parentField]: entity._id }).select("_id")
    const ids = [entity._id, ...children.map(c => c._id)]
    const userOrgIDs = await Employee.distinct("organizationID", { [employeeField]: { $in: ids } })

    for (const userOrg of userOrgIDs) {
        if (!userOrg) continue
        const scope = await visibilityScopeOf(userOrg)
        if (!scope.has(target)) {
            const org = await Organization.findById(userOrg).select("name")
            return {
                ok: false,
                message: `Cannot move to "${destination.name}" — employees of "${org?.name || "another organization"}" use this ${label.toLowerCase()} and would lose access to it. Move it to a shared parent company instead.`,
            }
        }
    }

    return { ok: true, moved: true, newOrgID: destination._id, childIDs: children.map(c => c._id) }
}

// ── Ancestor-scoped masters: SalarySet and LeaveType ─────────────────────────
//
// These two resolve differently from Department/Designation: their lookups walk
// org → parent → grandparent and stop (SalarySet.controller.js resolveActiveSalarySets,
// LeaveType.controller.js), with nearest-org-wins on duplicate names. Descendant orgs are
// NOT visible. So the destination must be an ancestor of (or equal to) every org already
// using the master — which is exactly what "lift it onto the group parent" does.
//
// Two extra hazards these have and Department/Designation do not:
//   1. Unique index on { organizationID, name } (LeaveType) and nearest-org-wins
//      shadowing (SalarySet): a same-named master already on the destination means the
//      move either throws E11000 or silently shadows. Both are reported, never applied.
//   2. Cross-references BETWEEN masters — SalarySet.baseComponents /
//      formulaConfig.subtractComponents, LeaveType.setoffLeaveTypeID. Move "HRA = 50% of
//      Basic Pay" up to the group and leave "Basic Pay" behind and the formula points at a
//      component the group cannot see; the salary engine then resolves it to nothing. So a
//      referenced master must either be moving in the SAME batch, already sit on the
//      destination or one of its ancestors, or be a system default.

const refIDsOf = (doc, refPaths) => {
    const out = []
    for (const path of refPaths) {
        const val = path.split(".").reduce((o, k) => (o == null ? o : o[k]), doc)
        if (!val) continue
        if (Array.isArray(val)) out.push(...val.map(idStr).filter(Boolean))
        else out.push(idStr(val))
    }
    return [...new Set(out)].filter(Boolean)
}

/**
 * Validates moving one SalarySet / LeaveType to another organization.
 *
 * @param {Model}  Model      SalarySet or LeaveType
 * @param {Object} entity     the current document (lean or hydrated)
 * @param {String} newOrgID   destination org
 * @param {Object} opts
 *   - label         "Salary Set" | "Leave Type"
 *   - refPaths      paths on the doc holding refs to sibling masters
 *   - usageOrgIDs   orgs already using this master (caller supplies — the "used by" query
 *                   differs per entity; pass [] when there is nothing to check)
 *   - alsoMovingIDs ids moving in the same batch, so cross-refs between them are fine
 *   - allowedOrgs   Set of org ids the actor may act on, or null for Admin
 */
export const validateAncestorScopedMove = async (Model, entity, newOrgID, {
    label = "Master",
    refPaths = [],
    usageOrgIDs = [],
    alsoMovingIDs = [],
    allowedOrgs = null,
} = {}) => {
    const currentOrg = idStr(entity.organizationID)
    const target = idStr(newOrgID)

    if (!target || target === currentOrg) return { ok: true, moved: false }
    if (entity.isSystemDefault) {
        return { ok: false, message: `System-default ${label.toLowerCase()}s belong to no organization and cannot be moved` }
    }
    if (allowedOrgs && !allowedOrgs.has(target)) {
        return { ok: false, message: "Destination organization is outside your scope" }
    }

    const destination = await Organization.findById(target).select("_id name")
    if (!destination) return { ok: false, message: "Destination organization not found" }

    // Orgs the destination is reachable FROM (destination + everything below it).
    const destAncestors = new Set([target, ...(await fetchAncestorOrganizationIds(target)).map(idStr)])

    // 1. Name clash on the destination.
    const clash = await Model.findOne({
        organizationID: destination._id,
        name: new RegExp(`^${String(entity.name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
        _id: { $ne: entity._id },
    }).select("_id name")
    if (clash) {
        return { ok: false, message: `"${clash.name}" already exists on "${destination.name}". Merge the two first — moving would create a duplicate the resolver would silently shadow.` }
    }

    // 2. Everyone already using it must still reach the destination (ancestors only).
    for (const usageOrg of usageOrgIDs) {
        if (!usageOrg) continue
        const scope = new Set([idStr(usageOrg), ...(await fetchAncestorOrganizationIds(usageOrg)).map(idStr)])
        if (!scope.has(target)) {
            const org = await Organization.findById(usageOrg).select("name")
            return {
                ok: false,
                message: `Cannot move to "${destination.name}" — "${org?.name || "another organization"}" already uses this ${label.toLowerCase()} and only sees its own org and parents. Move it to a shared parent company instead.`,
            }
        }
    }

    // 3. Cross-referenced masters must land somewhere the destination can see.
    const batch = new Set(alsoMovingIDs.map(idStr))
    for (const refID of refIDsOf(entity, refPaths)) {
        if (batch.has(refID)) continue
        const ref = await Model.findById(refID).select("name organizationID isSystemDefault")
        if (!ref || ref.isSystemDefault) continue
        if (!destAncestors.has(idStr(ref.organizationID))) {
            return {
                ok: false,
                message: `"${entity.name}" refers to "${ref.name}", which would stay behind and become unreachable from "${destination.name}". Move both together.`,
            }
        }
    }

    return { ok: true, moved: true, newOrgID: destination._id, childIDs: [] }
}

/** Orgs whose payroll already references a salary set. */
export const salarySetUsageOrgIDs = (setID) =>
    Salary.distinct("organizationID", { "salarySets.set": setID })

/** Orgs whose employees already hold leave under a leave type. */
export const leaveTypeUsageOrgIDs = (leaveTypeID) =>
    Leave.distinct("organizationID", {
        $or: [{ leaveType: leaveTypeID }, { originalLeaveTypeID: leaveTypeID }],
    })

export default validateOrgMove
