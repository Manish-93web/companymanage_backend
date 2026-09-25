/**
 * audienceResolver.js — one audience shape for every new module, per
 * Docs/TIER_C_MODULES_OVERVIEW.md §2.1.
 *
 * `Notice.model.js` and `Policy.model.js` already model "who this applies to" as two
 * different shapes. A third module (training assignment, survey targeting, a grievance
 * committee's scope) must not become a fourth — so this is the superset shape new modules
 * target directly, plus two adapters that let it also read the two existing shapes without
 * either of them being rewritten (out of scope — they are live code).
 *
 * Superset shape:
 *   { scope: 'all'|'department'|'designation'|'team'|'employee'|'employment_type',
 *     departmentIDs[], designationIDs[], teamIDs[], employeeIDs[], employmentTypes[] }
 */

import { Employee } from "../models/Employee.model.js"
import { Team } from "../models/Team.model.js"
import { getDepartmentDescendantIds } from "./hierarchyHelpers.js"

const idStr = (v) => (v?._id || v)?.toString()

/**
 * Resolve an audience (superset shape) to the Employee _ids it reaches.
 *
 * @param {Object} audience  superset shape (see header)
 * @param {Object} [opts]
 * @param {string[]} [opts.orgIDs]      restrict resolution to these organizations (required for
 *                                      every scope except a caller that already scoped `employeeIDs`
 *                                      itself); omitted = no org restriction.
 * @param {boolean} [opts.activeOnly=true]
 * @returns {Promise<{ employeeIDs: string[], resolvedCount: number,
 *   unresolved: { emptyDepartments: string[], emptyTeams: string[] } }>}
 */
export const resolveAudienceEmployeeIds = async (audience, { orgIDs, activeOnly = true } = {}) => {
    const unresolved = { emptyDepartments: [], emptyTeams: [] }
    const baseFilter = {}
    if (activeOnly) baseFilter.status = "Active"
    if (orgIDs?.length) baseFilter.organizationID = { $in: orgIDs }

    if (!audience || audience.scope === "all") {
        const employees = await Employee.find(baseFilter).select("_id").lean()
        const employeeIDs = employees.map(e => e._id.toString())
        return { employeeIDs, resolvedCount: employeeIDs.length, unresolved }
    }

    switch (audience.scope) {
        case "department": {
            const requested = (audience.departmentIDs || []).map(idStr).filter(Boolean)
            if (!requested.length) return { employeeIDs: [], resolvedCount: 0, unresolved }
            // Roll parent → sub-departments — a parent-department audience must not silently
            // exclude its own sub-departments (the "half my team never got it" bug class).
            const descendantsByRequested = new Map()
            for (const deptId of requested) {
                descendantsByRequested.set(deptId, await getDepartmentDescendantIds(deptId))
            }
            const allIds = [...new Set([...descendantsByRequested.values()].flat())]
            const employees = await Employee.find({ ...baseFilter, department: { $in: allIds } })
                .select("_id department").lean()
            const matchedDeptIds = new Set(employees.map(e => idStr(e.department)))
            unresolved.emptyDepartments = requested.filter(deptId => {
                const rolledIds = descendantsByRequested.get(deptId) || [deptId]
                return !rolledIds.some(id => matchedDeptIds.has(id))
            })
            const employeeIDs = employees.map(e => e._id.toString())
            return { employeeIDs, resolvedCount: employeeIDs.length, unresolved }
        }

        case "designation": {
            const ids = (audience.designationIDs || []).map(idStr).filter(Boolean)
            if (!ids.length) return { employeeIDs: [], resolvedCount: 0, unresolved }
            const employees = await Employee.find({ ...baseFilter, designation: { $in: ids } }).select("_id").lean()
            const employeeIDs = employees.map(e => e._id.toString())
            return { employeeIDs, resolvedCount: employeeIDs.length, unresolved }
        }

        case "team": {
            const teamIds = (audience.teamIDs || []).map(idStr).filter(Boolean)
            if (!teamIds.length) return { employeeIDs: [], resolvedCount: 0, unresolved }
            const teams = await Team.find({ _id: { $in: teamIds } }).select("members manager teamLead").lean()
            const foundTeamIds = new Set(teams.map(t => t._id.toString()))
            unresolved.emptyTeams = teamIds.filter(id => !foundTeamIds.has(id))
            const memberIDs = [...new Set(teams.flatMap(t => [
                ...(t.members || []), ...(t.manager ? [t.manager] : []), ...(t.teamLead ? [t.teamLead] : []),
            ]).map(idStr).filter(Boolean))]
            if (!memberIDs.length) return { employeeIDs: [], resolvedCount: 0, unresolved }
            const employees = await Employee.find({ ...baseFilter, _id: { $in: memberIDs } }).select("_id").lean()
            const employeeIDs = employees.map(e => e._id.toString())
            return { employeeIDs, resolvedCount: employeeIDs.length, unresolved }
        }

        case "employee": {
            const ids = (audience.employeeIDs || []).map(idStr).filter(Boolean)
            if (!ids.length) return { employeeIDs: [], resolvedCount: 0, unresolved }
            const employees = await Employee.find({ ...baseFilter, _id: { $in: ids } }).select("_id").lean()
            const employeeIDs = employees.map(e => e._id.toString())
            return { employeeIDs, resolvedCount: employeeIDs.length, unresolved }
        }

        case "employment_type": {
            const types = audience.employmentTypes || []
            if (!types.length) return { employeeIDs: [], resolvedCount: 0, unresolved }
            const employees = await Employee.find({ ...baseFilter, employmentType: { $in: types } }).select("_id").lean()
            const employeeIDs = employees.map(e => e._id.toString())
            return { employeeIDs, resolvedCount: employeeIDs.length, unresolved }
        }

        default:
            console.error(`[audienceResolver] unhandled scope "${audience.scope}" — no recipients resolved`)
            return { employeeIDs: [], resolvedCount: 0, unresolved }
    }
}

/**
 * Adapter — Notice.audience ('Organization'|'Department-Specific'|'Employee-Specific'|
 * 'Team-Specific'; no designation-only or employment-type scope exists on Notice) → superset
 * shape. Notice itself is NOT migrated (live code, out of scope for Phase 0) — this only lets
 * a caller feed a Notice doc through the one resolver above.
 */
export const adaptNoticeAudience = (notice) => {
    switch (notice?.audience) {
        case "Organization":
            return { scope: "all" }
        case "Department-Specific":
            return { scope: "department", departmentIDs: (notice.departments?.length ? notice.departments : [notice.department]).filter(Boolean) }
        case "Designation-Specific":
            return { scope: "designation", designationIDs: notice.designations || [] }
        case "Employee-Specific":
            return { scope: "employee", employeeIDs: (notice.employees?.length ? notice.employees : [notice.employee]).filter(Boolean) }
        case "Team-Specific":
            return { scope: "team", teamIDs: notice.teams || [] }
        default:
            return { scope: "all" }
    }
}

/**
 * Adapter — Policy.applicableTo ({ scope: 'all'|'department'|'designation'|'employment_type',
 * ids[], employmentTypes[] }) → superset shape.
 */
export const adaptPolicyAudience = (applicableTo) => {
    const scope = applicableTo?.scope || "all"
    if (scope === "department") return { scope, departmentIDs: applicableTo.ids || [] }
    if (scope === "designation") return { scope, designationIDs: applicableTo.ids || [] }
    if (scope === "employment_type") return { scope, employmentTypes: applicableTo.employmentTypes || [] }
    return { scope: "all" }
}
