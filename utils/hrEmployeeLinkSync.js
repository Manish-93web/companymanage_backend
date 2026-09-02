import { HumanResources } from '../models/HR.model.js'
import { Employee } from '../models/Employee.model.js'

// Phase 3 of the HR<->Employee link (see memory project_hr_employee_link). Once an HR login
// and an Employee record are linked (linkedEmployeeID/linkedHRID), the two logins represent
// ONE PERSON, so a name/contact change on either side should not silently drift the other.
//
// Deliberately narrow: identity fields only. Never `email` (login identifier + its own
// uniqueness/verification implications — a mismatch there is safer left to a manual edit than
// an automatic one) and never `role` (an HR role and an Employee role are unrelated concepts
// that happen to share a field name).
const SYNCED_FIELDS = ['firstname', 'lastname', 'contactnumber']

const buildUpdate = (changes) => {
    const update = {}
    for (const field of SYNCED_FIELDS) {
        if (changes?.[field]) update[field] = changes[field]
    }
    return update
}

// Call after saving/updating an HR record. `changes` is the raw candidate values for THIS
// update (e.g. req.body or the sanitized update object) — only keys both in SYNCED_FIELDS and
// truthy are ever written, so an update that never touched a field can't blank it on the
// other side, and a linked Employee can never be silently created or altered otherwise.
//
// Never throws: `Employee.contactnumber` carries a partial-unique-among-Active index, so a
// synced value CAN legitimately collide with an unrelated employee's number. That is a data
// problem for someone to resolve manually — it must never turn "HR renamed themselves" into a
// failed request when the rename itself already saved fine. Matches this codebase's existing
// fire-and-forget convention for side effects (e.g. applyAssignmentRulesToUser's own .catch()).
export const syncLinkedEmployeeFromHR = async (hr, changes) => {
    if (!hr?.linkedEmployeeID) return
    const update = buildUpdate(changes)
    if (Object.keys(update).length === 0) return
    try {
        await Employee.updateOne({ _id: hr.linkedEmployeeID }, { $set: update })
    } catch (err) {
        console.error('[HR-EMPLOYEE-LINK-SYNC] Failed to sync HR -> linked Employee', hr.linkedEmployeeID, err.message)
    }
}

// Mirror of syncLinkedEmployeeFromHR for the Employee -> HR direction. Same never-throws
// contract, even though HumanResources.contactnumber has no unique constraint today — the
// guarantee should not depend on that staying true.
export const syncLinkedHRFromEmployee = async (employee, changes) => {
    if (!employee?.linkedHRID) return
    const update = buildUpdate(changes)
    if (Object.keys(update).length === 0) return
    try {
        await HumanResources.updateOne({ _id: employee.linkedHRID }, { $set: update })
    } catch (err) {
        console.error('[HR-EMPLOYEE-LINK-SYNC] Failed to sync Employee -> linked HR', employee.linkedHRID, err.message)
    }
}
