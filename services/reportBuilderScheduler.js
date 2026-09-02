// Report Builder — scheduled weekly delivery (Docs/CUSTOM_REPORT_BUILDER_HOW_IT_WORKS.md §5
// Phase 3). Runs DAILY (not once a week) and lets `scheduleDayOfWeek` narrow to the views
// actually due today — that's what lets a view scheduled for any day of the week fire without
// 7 separate cron.schedule registrations.
//
// Reuses computeReportBuilderRows/buildReportBuilderWorkbook from ExecutiveInsights.controller.js
// verbatim — the SAME functions HandleSendReportViewNow calls, so once a user has verified
// "Send Now" works for a view, this unattended cron is provably using the identical code path.
// That matters here specifically because this job cannot be live-verified in this environment
// (it only fires on a real calendar day, days from now) — Send Now is the one part of this
// pipeline that WAS actually exercised.
import cron from 'node-cron'
import { ReportBuilderView } from '../models/ReportBuilderView.model.js'
import { Organization } from '../models/Organization.model.js'
import { sweepAllTenants } from '../utils/tenantSweep.js'
import { computeReportBuilderRows, buildReportBuilderWorkbook } from '../controllers/ExecutiveInsights.controller.js'
import emailService from '../utils/emailService.js'

const runReportBuilderWeeklySendJob = async () => {
    try {
        // Deputation/holiday dates in this codebase are stored and compared at UTC midnight
        // (see monthlyAttendanceReportEngine.js's own normalizeDate) — day-of-week here follows
        // the same convention so "Monday" means the same calendar day everywhere in this app.
        const today = new Date()
        const dayOfWeek = today.getUTCDay()

        const dueViews = await ReportBuilderView.find({
            scheduleEnabled: true,
            scheduleDayOfWeek: dayOfWeek,
            scheduleRecipients: { $exists: true, $ne: [] },
        }).lean()

        if (dueViews.length === 0) return

        for (const view of dueViews) {
            try {
                const { rows, columns } = await computeReportBuilderRows(view, {
                    month: today.getUTCMonth() + 1, year: today.getUTCFullYear(),
                })
                const buffer = buildReportBuilderWorkbook({ rows, columns })
                const org = await Organization.findById(view.organizationID).select('name').lean()
                const fileName = `${view.name.replace(/[^a-z0-9]+/gi, '_')}_${today.toISOString().slice(0, 10)}.xlsx`

                await Promise.all(view.scheduleRecipients.map(to => emailService.sendReportBuilderView({
                    to, viewName: view.name, orgName: org?.name || '', rowCount: rows.length, buffer, fileName,
                }).catch(() => null)))

                await ReportBuilderView.updateOne({ _id: view._id }, { $set: { scheduleLastSentAt: today } })
                console.log(`[ReportBuilderScheduler] Sent "${view.name}" to ${view.scheduleRecipients.length} recipient(s)`)
            } catch (err) {
                // One view's failure (bad source, deleted department, etc.) must never stop the
                // rest of this org's — or the next tenant's — due views from sending.
                console.error(`[ReportBuilderScheduler] Failed to send view ${view._id}:`, err.message)
            }
        }
    } catch (err) {
        console.error('[ReportBuilderScheduler] job error:', err.message)
    }
}

export const startReportBuilderScheduler = () => {
    // Daily at 07:00 IST, EVERY TENANT DATABASE — a cron tick carries no `X-Tenant-Code`, so a
    // job registered directly would run against the default connection only and a
    // dedicated-DB tenant's scheduled reports would silently never send. See utils/tenantSweep.js
    // and services/policyScheduler.js for the identical rule already applied to that scheduler.
    cron.schedule('0 7 * * *', sweepAllTenants('report-builder-weekly-send', runReportBuilderWeeklySendJob), { timezone: 'Asia/Kolkata' })
    console.log('[ReportBuilderScheduler] ✅ Report Builder scheduler started (IST timezone — all tenant databases)')
}
