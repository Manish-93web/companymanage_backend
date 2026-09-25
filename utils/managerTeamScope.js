import { Employee } from "../models/Employee.model.js"
import { Team } from "../models/Team.model.js"
import { ApprovalDelegation } from "../models/ApprovalDelegation.model.js"
import { hostManagedEmployeeIDs, resolveAssignment } from "./assignmentResolver.js"

// Active delegators who have handed `delegateeID` approval authority for `type`
// ('LEAVE'|'ATTENDANCE'|'WFH'|'EXPENSE') right now — an 'ALL' delegation always
// matches too. Used by the legacy per-module approve/reject handlers (Leave,
// Reimbursement, RegularizationRequest), which each hand-roll their own "is this
// employee mine" check instead of calling resolveManagedEmployeeIDs above, so each
// needs this unioned into its own team-membership query/check individually — see
// Docs/APPROVAL_WORKFLOW_HOW_IT_WORKS.md for the full delegation wiring.
export const getActiveDelegatorIDs = async (delegateeID, type) => {
    if (!delegateeID) return []
    const now = new Date()
    const rows = await ApprovalDelegation.find({
        delegateeID, isActive: true, startDate: { $lte: now }, endDate: { $gte: now },
        delegationTypes: { $in: [type, 'ALL'] },
    }).select('delegatorID').lean()
    return rows.map(r => r.delegatorID)
}

// Resolve the full set of employees visible to a Manager.
// Sources unioned:
//   1. Legacy reporting fields — Employee.reportingManagerIDs / matrixManagerIDs
//   2. Team entity members — any active Team where manager OR teamLead = managerID
//   3. Host-manager deputations — employees deputed IN under this manager
//      (Deputation.hostManagerIDs), for the duration of the deputation. Phase 2,
//      docs/DEPUTATION.md §3: this is what "hostManagerIDs drives approval routing"
//      means in practice. Queried via the resolver, never directly (§15.3).
//
// Returns:
//   { allIDs: string[], primarySet: Set<string> }
//   - allIDs: deduped employee _id strings (only Active employees, unless includeInactive=true)
//   - primarySet: subset that has reportingManagerIDs containing managerID (i.e. the
//     manager has approval authority over them). Use for UI tagging
//     (primary vs matrix/team-only = read-only).
export const resolveManagedEmployeeIDs = async (managerID, { includeInactive = false } = {}) => {
    if (!managerID) return { allIDs: [], primarySet: new Set() }

    const [legacy, teams, hostManaged] = await Promise.all([
        Employee.find({
            $or: [
                { reportingManagerIDs: managerID },
                { matrixManagerIDs: managerID }
            ]
        }).select('_id reportingManagerIDs status').lean(),
        Team.find({
            $or: [{ manager: managerID }, { teamLead: managerID }],
            isActive: true
        }).select('members').lean(),
        hostManagedEmployeeIDs(managerID)
    ])

    const mgrIdStr = managerID.toString()
    const allSet = new Set()
    const primarySet = new Set()

    for (const e of legacy) {
        if (!includeInactive && e.status !== 'Active') continue
        const idStr = e._id.toString()
        allSet.add(idStr)
        if ((e.reportingManagerIDs || []).some(rid => rid?.toString() === mgrIdStr)) {
            primarySet.add(idStr)
        }
    }

    // Collect team-member IDs first; filter for Active in a single query below.
    const teamMemberIDs = new Set()
    for (const t of teams) {
        for (const m of (t.members || [])) {
            if (m) teamMemberIDs.add(m.toString())
        }
    }

    if (teamMemberIDs.size) {
        const filter = { _id: { $in: Array.from(teamMemberIDs) } }
        if (!includeInactive) filter.status = 'Active'
        const teamMembers = await Employee.find(filter).select('_id').lean()
        for (const m of teamMembers) allSet.add(m._id.toString())
    }

    // Host-manager deputations. These go into primarySet, not just allSet: a host manager
    // named on the deputation is a real approver for the person, so treating them as
    // matrix/read-only would hide the approve button from exactly the person meant to use it.
    if (hostManaged.length) {
        const filter = { _id: { $in: hostManaged } }
        if (!includeInactive) filter.status = 'Active'
        const deputedIn = await Employee.find(filter).select('_id').lean()
        for (const m of deputedIn) {
            const idStr = m._id.toString()
            allSet.add(idStr)
            primarySet.add(idStr)
        }
    }

    return { allIDs: Array.from(allSet), primarySet }
}

// Inverse direction: given an employee, find every manager who should be
// notified when this employee triggers an event (leave / regularization / WFH / etc.).
//
// Unions:
//   1. Employee.reportingManagerIDs       (primary — has approval authority)
//   2. Employee.matrixManagerIDs          (matrix — FYI / no approval by default)
//   3. Team.manager / Team.teamLead       where employee is in Team.members and Team.isActive
//
// Returns:
//   { primaryIds: string[], matrixIds: string[] }
//   - primaryIds: managers with approval authority (legacy reporting + team manager + team lead)
//   - matrixIds: FYI-only (matrix legacy), deduped against primary
//
// Notes:
//   - All ids are strings (dedup-safe)
//   - Inactive employees pass through unchanged; caller decides filtering
export const resolveEmployeeManagers = async (employeeOrId) => {
    if (!employeeOrId) return { primaryIds: [], matrixIds: [] }

    // Accept either an Employee doc (lean or hydrated) or a plain id
    let emp = employeeOrId
    if (typeof employeeOrId === 'string' || (employeeOrId._bsontype && !emp.reportingManagerIDs)) {
        emp = await Employee.findById(employeeOrId).select('_id reportingManagerIDs matrixManagerIDs').lean()
        if (!emp) return { primaryIds: [], matrixIds: [] }
    }

    const empId = (emp._id || employeeOrId).toString()

    const primarySet = new Set()
    const matrixSet = new Set()

    for (const id of (emp.reportingManagerIDs || [])) {
        if (id) primarySet.add(id.toString())
    }
    for (const id of (emp.matrixManagerIDs || [])) {
        if (id) matrixSet.add(id.toString())
    }

    // Team entity discovery — any active team where employee is a member
    const teams = await Team.find({
        members: empId,
        isActive: true
    }).select('manager teamLead').lean()

    for (const t of teams) {
        if (t.manager) primarySet.add(t.manager.toString())
        if (t.teamLead) primarySet.add(t.teamLead.toString())
    }

    // Host managers of an in-force deputation (Phase 2, §3/§7).
    //
    // Gated on the LEAVE APPROVAL axis, unlike resolveManagedEmployeeIDs above: this
    // function drives who gets notified about a request, and notifying a host manager who
    // cannot act on it is noise. Under 'home' the host has no say, so they are not told.
    const assignment = await resolveAssignment(emp, new Date())
    if (assignment?.isDeputed && ['host', 'both'].includes(assignment.deputation?.leaveApprovalOwner)) {
        for (const id of (assignment.hostManagerIDs || [])) {
            if (id) primarySet.add(id.toString())
        }
    }

    // Matrix is FYI-only; if same id appears in primary, drop from matrix to avoid double-notify
    for (const id of primarySet) matrixSet.delete(id)

    return {
        primaryIds: Array.from(primarySet),
        matrixIds: Array.from(matrixSet),
    }
}
