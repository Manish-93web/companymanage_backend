import cron from 'node-cron'
import { Policy } from '../models/Policy.model.js'
import { PolicyAcknowledgment } from '../models/PolicyAcknowledgment.model.js'
import { Employee } from '../models/Employee.model.js'
import { sweepAllTenants } from '../utils/tenantSweep.js'

// ─── Helpers ──────────────────────────────────────────────────────────────────

const getApplicableEmployeeIds = async (policy) => {
    const baseQuery = { organizationID: policy.organizationID, status: 'Active' }
    const { scope, ids, employmentTypes } = policy.applicableTo

    if (scope === 'all') {
        return (await Employee.find(baseQuery).select('_id')).map(e => e._id)
    }
    if (scope === 'department') {
        return (await Employee.find({ ...baseQuery, department: { $in: ids } }).select('_id')).map(e => e._id)
    }
    if (scope === 'designation') {
        return (await Employee.find({ ...baseQuery, designation: { $in: ids } }).select('_id')).map(e => e._id)
    }
    if (scope === 'employment_type') {
        return (await Employee.find({ ...baseQuery, employmentType: { $in: employmentTypes } }).select('_id')).map(e => e._id)
    }
    return []
}

// ─── Job 1: Mark overdue acknowledgments ─────────────────────────────────────
// Runs every day at 00:05 AM.
// Finds all active policies whose acknowledgment deadline has passed and marks
// any still-pending acknowledgment records as 'overdue'.
const runMarkOverdueJob = async () => {
    try {
        const now = new Date()

        const overduePolicies = await Policy.find({
            status: 'active',
            isAcknowledgmentRequired: true,
            acknowledgmentDeadline: { $lt: now, $ne: null }
        }).select('_id')

        if (overduePolicies.length === 0) return

        const result = await PolicyAcknowledgment.updateMany(
            { policy: { $in: overduePolicies.map(p => p._id) }, status: 'pending' },
            { status: 'overdue' }
        )

        if (result.modifiedCount > 0) {
            console.log(`[PolicyScheduler] Overdue job: marked ${result.modifiedCount} acknowledgments as overdue`)
        }
    } catch (err) {
        console.error('[PolicyScheduler] Overdue job error:', err.message)
    }
}

// ─── Job 2: Review date warning ───────────────────────────────────────────────
// Runs every day at 00:10 AM.
// Logs all active policies whose reviewDate is within 30 days or already passed,
// so it's visible in server logs and can be picked up by any log aggregation tool.
// When a notification service is added, replace the console.warn with a send call.
const runReviewDateWarningJob = async () => {
    try {
        const now = new Date()
        const in30Days = new Date(now)
        in30Days.setDate(in30Days.getDate() + 30)

        const duePolicies = await Policy.find({
            status: 'active',
            reviewDate: { $lte: in30Days, $ne: null }
        }).select('_id title organizationID reviewDate')

        if (duePolicies.length === 0) return

        for (const policy of duePolicies) {
            const isOverdue = policy.reviewDate < now
            const daysUntilDue = Math.ceil((policy.reviewDate - now) / (1000 * 60 * 60 * 24))

            if (isOverdue) {
                console.warn(`[PolicyScheduler] REVIEW OVERDUE — "${policy.title}" (org: ${policy.organizationID}) review date was ${policy.reviewDate.toDateString()}`)
            } else {
                console.warn(`[PolicyScheduler] REVIEW DUE SOON — "${policy.title}" (org: ${policy.organizationID}) review due in ${daysUntilDue} day(s) on ${policy.reviewDate.toDateString()}`)
            }
        }
    } catch (err) {
        console.error('[PolicyScheduler] Review date job error:', err.message)
    }
}

// ─── Job 3: Auto-trigger re-acknowledgment cycles ────────────────────────────
// Runs every day at 00:15 AM.
// Finds active policies with a reAcknowledgmentCycleDays set whose cycle period
// has elapsed since the last trigger (or since publishedAt for first cycle).
// Automatically creates new pending acknowledgment records for the next cycle.
const runReAcknowledgmentCycleJob = async () => {
    try {
        const now = new Date()

        const cyclePolicies = await Policy.find({
            status: 'active',
            isAcknowledgmentRequired: true,
            reAcknowledgmentCycleDays: { $ne: null, $exists: true }
        }).select('_id title organizationID version applicableTo reAcknowledgmentCycleDays lastReAcknowledgmentTriggeredAt publishedAt')

        for (const policy of cyclePolicies) {
            const referenceDate = policy.lastReAcknowledgmentTriggeredAt || policy.publishedAt
            if (!referenceDate) continue

            const nextDueDate = new Date(referenceDate)
            nextDueDate.setDate(nextDueDate.getDate() + policy.reAcknowledgmentCycleDays)

            if (nextDueDate > now) continue  // not due yet

            // Find the current max cycle for this policy
            const maxCycleResult = await PolicyAcknowledgment.aggregate([
                { $match: { policy: policy._id } },
                { $group: { _id: null, maxCycle: { $max: '$cycle' } } }
            ])
            const newCycle = (maxCycleResult[0]?.maxCycle || 0) + 1

            const employeeIds = await getApplicableEmployeeIds(policy)
            if (employeeIds.length === 0) continue

            const ackDocs = employeeIds.map(empId => ({
                policy: policy._id,
                employee: empId,
                version: policy.version,
                cycle: newCycle,
                status: 'pending',
                organizationID: policy.organizationID
            }))

            await PolicyAcknowledgment.insertMany(ackDocs, { ordered: false }).catch(() => {})

            policy.lastReAcknowledgmentTriggeredAt = now
            await policy.save()

            console.log(`[PolicyScheduler] Re-ack cycle ${newCycle} auto-triggered for "${policy.title}" — ${employeeIds.length} employees assigned`)
        }
    } catch (err) {
        console.error('[PolicyScheduler] Re-acknowledgment cycle job error:', err.message)
    }
}

// ─── Register all cron jobs ───────────────────────────────────────────────────
//
// EVERY TENANT DATABASE. A cron tick carries no `X-Tenant-Code`, so a job registered
// directly would run against the default connection only, and a dedicated-DB tenant would
// silently receive no overdue marks, review warnings or re-acknowledgment cycles — see
// utils/tenantSweep.js and Docs/LETTERS_AUTOMATION_AND_TEMPLATES_PLAN.md §5 change log (g).
export const startPolicyScheduler = () => {
    // Mark overdue acknowledgments — daily at 00:05
    cron.schedule('5 0 * * *', sweepAllTenants('policy-mark-overdue', runMarkOverdueJob), { timezone: 'Asia/Kolkata' })

    // Review date warnings — daily at 00:10
    cron.schedule('10 0 * * *', sweepAllTenants('policy-review-warning', runReviewDateWarningJob), { timezone: 'Asia/Kolkata' })

    // Auto-trigger re-acknowledgment cycles — daily at 00:15
    cron.schedule('15 0 * * *', sweepAllTenants('policy-reack-cycle', runReAcknowledgmentCycleJob), { timezone: 'Asia/Kolkata' })

    console.log('[PolicyScheduler] ✅ Policy scheduler started (IST timezone — all tenant databases)')
}
