import cron from 'node-cron'
import { Grievance } from '../models/Grievance.model.js'
import { applyEscalation, notifyGrievanceEscalated, notifyGrievanceEscalationBlocked } from '../controllers/Grievance.controller.js'
import { logAction } from '../utils/logger.js'
import { sweepAllTenants } from '../utils/tenantSweep.js'

/**
 * Daily automatic escalation sweep — GRIEVANCE_MODULE_PLAN.md §4.2.
 *
 * Matches `{ resolveDueAt: { $lt: now }, status: { $nin: [...] } }` — an overdue case that
 * hasn't reached a terminal state and isn't currently paused on the requester's own reply
 * ('awaiting_requester' excluded, same reasoning `HandleEscalateGrievance` itself uses).
 * `$ne: null` on `resolveDueAt` is NOT redundant with `$lt: now` — MongoDB's BSON comparison
 * order ranks `null` BELOW every Date, so a doc with no `resolveDueAt` at all (a category with
 * no `resolveByHours` configured) would otherwise satisfy `$lt: now` and get swept as
 * "overdue" when it has no SLA at all. `escalationExhausted: { $ne: true }` additionally
 * excludes a case that already ran out of escalation stages on a PREVIOUS sweep — without
 * this, an exhausted case would be re-processed and re-notify `GRIEVANCE_MANAGE` holders every
 * single day it stays overdue, which is not escalation, just noise.
 *
 * `applyEscalation` is the EXACT SAME function `PATCH /:id/escalate` calls (see
 * Grievance.controller.js's own doc comment on it) — this file only decides WHICH cases to
 * sweep and WHEN; it never re-implements what escalating means.
 */
// Exported (not just used internally via sweepAllTenants) so scripts/verifyGrievance.js can
// call the EXACT same sweep logic directly against the default connection — same reasoning
// every other verify script in this codebase imports the real handler rather than
// re-implementing its query, just for the cron's own job function instead of an HTTP handler.
export const runGrievanceEscalationSweep = async () => {
    const now = new Date()
    const overdue = await Grievance.find({
        resolveDueAt: { $lt: now, $ne: null },
        status: { $nin: ['resolved', 'closed', 'withdrawn', 'awaiting_requester'] },
        escalationExhausted: { $ne: true },
    })

    if (!overdue.length) return

    let escalated = 0, blocked = 0
    for (const doc of overdue) {
        try {
            const before = { status: doc.status, escalationLevel: doc.escalationLevel, assignedTo: doc.assignedTo }
            const result = await applyEscalation(doc, {
                reason: 'Automatic escalation — resolution SLA breached',
                actorID: null, actorModel: 'System', actorNameSnapshot: 'Escalation Scheduler',
            })
            await doc.save()

            // `logAction` reads its actor from `req`; a cron has none, so pass a synthetic
            // context and name the System actor explicitly through the overrides — same
            // convention `services/separationScheduler.js`'s own LWD sweep already uses.
            logAction(
                { ORGID: doc.organizationID, Role: 'System', headers: {} },
                'UPDATE', 'Grievance', doc._id, 'Grievance', before,
                { status: doc.status, escalationLevel: doc.escalationLevel, assignedTo: doc.assignedTo },
                `Grievance ${doc.grievanceNo} auto-escalation: ${result.outcome}`,
                { organizationID: doc.organizationID, performedBy: null, performedByName: 'System (Grievance Escalation Sweep)', role: 'System' },
            )

            if (result.outcome === 'escalated') {
                escalated++
                await notifyGrievanceEscalated(doc)
            } else {
                blocked++
                await notifyGrievanceEscalationBlocked(doc, doc.organizationID, result.outcome)
            }
        } catch (err) {
            console.error(`[GrievanceEscalationScheduler] failed for grievance ${doc._id}:`, err.message)
        }
    }

    if (escalated || blocked) {
        console.log(`[GrievanceEscalationScheduler] Swept ${overdue.length} overdue case(s): ${escalated} escalated, ${blocked} did not move.`)
    }
}

// EVERY TENANT DATABASE — a cron tick carries no `X-Tenant-Code`, so a job registered directly
// would run against the default connection only and silently skip every dedicated-DB tenant.
// See utils/tenantSweep.js and services/policyScheduler.js, which this file's structure mirrors.
export const startGrievanceEscalationScheduler = () => {
    // Daily at 00:20 IST — after the policy jobs (00:05/00:10/00:15); no actual ordering
    // dependency, just spread across the minute so every daily cron doesn't fire at :00 together.
    cron.schedule('20 0 * * *', sweepAllTenants('grievance-escalation', runGrievanceEscalationSweep), { timezone: 'Asia/Kolkata' })
    console.log('[GrievanceEscalationScheduler] ✅ Grievance escalation scheduler started (IST timezone — all tenant databases)')
}

export default { startGrievanceEscalationScheduler }
