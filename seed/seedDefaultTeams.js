import { Team } from "../models/Team.model.js"
import { Employee } from "../models/Employee.model.js"
import { TeamTransferHistory } from "../models/TeamTransferHistory.model.js"

// One-time migration: for every existing manager (employee whose _id appears in
// any employee's `reportingManagerIDs`), create a default Team containing all
// their direct reports — and stamp those reports' `teamIDs` / `primaryTeamID`.
//
// Idempotent: skips managers who already own a non-archived team.
// Safe to re-run; will only fill in gaps (e.g. newly-promoted managers).
//
// Why we need this: the Team Management module switches "My Team" from an
// implicit lookup-by-reportingManagerIDs to an explicit Team entity. Without
// this migration, existing managers would log in to an empty My Teams page.
export const seedDefaultTeamsFromReportingManagers = async () => {
    console.log('--- Starting Default Team Seed (from reportingManagerIDs) ---')

    // 1. Find distinct manager IDs referenced in any employee's reportingManagerIDs
    const managerIDs = await Employee.distinct('reportingManagerIDs', {
        reportingManagerIDs: { $ne: null, $not: { $size: 0 } }
    })
    console.log(`Found ${managerIDs.length} distinct managers in reportingManagerIDs`)

    let teamsCreated = 0
    let employeesAssigned = 0
    let managersSkipped = 0

    for (const managerID of managerIDs) {
        if (!managerID) continue

        // Skip if this manager already owns any active team (migration already done)
        const exists = await Team.findOne({ manager: managerID, isActive: true })
        if (exists) { managersSkipped++; continue }

        const manager = await Employee.findById(managerID)
            .select('firstname lastname organizationID')
            .lean()
        if (!manager) continue   // dangling reference

        // Collect all active direct reports
        const reports = await Employee.find({
            reportingManagerIDs: managerID,
            status: 'Active'
        }).select('_id').lean()

        if (!reports.length) continue   // manager with no current reports — skip

        const memberIDs = reports.map(r => r._id)
        const mgrName = `${manager.firstname || ''} ${manager.lastname || ''}`.trim() || 'Manager'

        const team = await Team.create({
            name: `${mgrName}'s Team`,
            description: `Auto-created from reportingManagerIDs migration`,
            manager: managerID,
            organizationID: manager.organizationID,
            members: memberIDs,
            color: '#3b82f6',
        })
        teamsCreated++

        // Stamp reports
        await Employee.updateMany(
            { _id: { $in: memberIDs } },
            { $addToSet: { teamIDs: team._id } }
        )
        await Employee.updateMany(
            { _id: { $in: memberIDs }, primaryTeamID: null },
            { $set: { primaryTeamID: team._id } }
        )
        employeesAssigned += memberIDs.length

        // History
        const historyDocs = memberIDs.map(empId => ({
            employee: empId,
            fromTeam: null,
            toTeam: team._id,
            action: 'Assigned',
            reason: 'Auto-migration: default team from reportingManagerIDs',
            organizationID: manager.organizationID,
            changedByType: 'Admin',
            changedByName: 'System Migration',
        }))
        if (historyDocs.length) await TeamTransferHistory.insertMany(historyDocs)
    }

    const summary = { teamsCreated, employeesAssigned, managersSkipped, managersScanned: managerIDs.length }
    console.log(`--- Default Team Seed Complete:`, summary, '---')
    return summary
}
