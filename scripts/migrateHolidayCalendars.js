/**
 * migrateHolidayCalendars.js
 *
 * Phase 4 (Holiday module) migration: gives every organization a "Default Calendar"
 * and attaches its existing holidays to it, so a holiday can also be scoped to a
 * department/designation/location without changing what anyone sees until an admin
 * actually configures one.
 *
 * ── WHAT IT DOES, PER ORG ────────────────────────────────────────────────────
 *   1. If the org has no HolidayCalendar with isDefault:true, create one named
 *      "Default Calendar".
 *   2. Every Holiday belonging to that org (organizationID match, calendarID
 *      currently null) gets calendarID set to that default calendar's _id.
 *
 * System-default holidays (organizationID: null, isSystemDefault: true) are left
 * alone — they have no single owning org, so they stay on the org-default RESOLUTION
 * path (utils/holidayResolver.js unions them in for every org) rather than being
 * pinned to one calendar.
 *
 * ── WHY THIS IS SAFE TO RUN REPEATEDLY, AND SAFE TO SKIP ────────────────────
 * The resolver treats `calendarID: null` and "this org's default calendar" as
 * IDENTICAL — both hit the org-default union path. So an org that never gets
 * migrated (or a holiday created before this ran) resolves exactly as it did before
 * Phase 4 shipped. This script is a tidy-up for the "Manage Calendar" UI to have
 * something to show, not a correctness dependency.
 *
 * Idempotent: an org that already has a default calendar is left alone (its
 * existing calendar is reused, not duplicated); a holiday that already has a
 * calendarID is left alone (never overwritten, even if it disagrees with what this
 * script would have picked — an admin's own assignment always wins).
 *
 * Usage:
 *   node scripts/migrateHolidayCalendars.js                    # DRY RUN, shared DB
 *   node scripts/migrateHolidayCalendars.js --apply
 *   node scripts/migrateHolidayCalendars.js --apply --all-tenants
 *
 * ALWAYS dry-run first and read the list.
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { Organization } from '../models/Organization.model.js'
import { Holiday } from '../models/Holiday.model.js'
import { HolidayCalendar } from '../models/HolidayCalendar.model.js'
import { TenantRegistry } from '../models/TenantRegistry.model.js'
import { getTenantConnByDbName } from '../utils/tenantConnections.js'
import { runWithTenant } from '../utils/tenantContext.js'

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const ALL_TENANTS = args.includes('--all-tenants')

const DEFAULT_CALENDAR_NAME = 'Default Calendar'

const runOne = async (dbLabel) => {
    const orgs = await Organization.find({}).select('_id name').lean()
    const existingDefaults = await HolidayCalendar.find({ isDefault: true })
        .select('_id organizationID').lean()
    const defaultByOrg = new Map(existingDefaults.map(c => [c.organizationID.toString(), c]))

    const report = {
        dbLabel,
        createdCalendars: [],   // { orgID, orgName, calendarID }
        reusedCalendars: [],    // { orgID, orgName, calendarID } — already had a default
        stampedHolidays: [],    // { orgID, orgName, holidayID, holidayName, calendarID }
        orgsWithNoHolidays: 0,
    }

    for (const org of orgs) {
        const orgId = org._id.toString()
        let calendar = defaultByOrg.get(orgId)

        if (calendar) {
            report.reusedCalendars.push({ orgID: orgId, orgName: org.name, calendarID: calendar._id.toString() })
        } else {
            if (APPLY) {
                calendar = await HolidayCalendar.create({
                    name: DEFAULT_CALENDAR_NAME,
                    organizationID: org._id,
                    isDefault: true,
                    isActive: true,
                    createdByType: 'HumanResources',
                    createdByName: 'System (Holiday Calendar Migration)',
                })
            }
            report.createdCalendars.push({
                orgID: orgId, orgName: org.name,
                calendarID: calendar ? calendar._id.toString() : '(dry run — not created)',
            })
        }

        // This org's holidays that still need a calendar (calendarID: null, not a
        // system default — those never get pinned to one org's calendar).
        const candidateHolidays = await Holiday.find({
            organizationID: org._id,
            calendarID: null,
            isSystemDefault: { $ne: true },
        }).select('_id name date').lean()

        if (!candidateHolidays.length) {
            report.orgsWithNoHolidays++
            continue
        }

        for (const h of candidateHolidays) {
            report.stampedHolidays.push({
                orgID: orgId, orgName: org.name,
                holidayID: h._id.toString(), holidayName: h.name,
                calendarID: calendar ? calendar._id.toString() : '(dry run)',
            })
        }

        if (APPLY && calendar) {
            await Holiday.updateMany(
                { _id: { $in: candidateHolidays.map(h => h._id) } },
                { $set: { calendarID: calendar._id } }
            )
        }
    }

    return report
}

const print = (r) => {
    console.log(`\n=== ${r.dbLabel} ===`)
    console.log(`  Calendars created: ${r.createdCalendars.length}`)
    for (const c of r.createdCalendars) console.log(`    + ${c.orgName} → ${c.calendarID}`)
    console.log(`  Calendars already present (reused): ${r.reusedCalendars.length}`)
    console.log(`  Holidays ${APPLY ? 'stamped' : 'to be stamped'}: ${r.stampedHolidays.length}`)
    for (const h of r.stampedHolidays) console.log(`    - [${h.orgName}] ${h.holidayName} (${h.holidayID}) → calendar ${h.calendarID}`)
    console.log(`  Orgs with zero holidays (default calendar only): ${r.orgsWithNoHolidays}`)
}

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI)
    console.log(APPLY ? '*** APPLY MODE — this writes ***' : 'DRY RUN — nothing will be written. Re-run with --apply.')

    const reports = [await runOne(mongoose.connection.name)]

    if (ALL_TENANTS) {
        const tenants = await TenantRegistry.find(
            { isolation: 'dedicated', status: { $nin: ['suspended', 'provisioning', 'failed'] } },
            { tenantCode: 1, dbName: 1, clusterUri: 1 },
        ).lean()
        for (const t of tenants) {
            if (!t.dbName) continue
            try {
                const conn = getTenantConnByDbName(t.dbName, t.clusterUri)
                await conn.asPromise?.()
                reports.push(await runWithTenant({ tenantCode: t.tenantCode, conn }, () => runOne(t.dbName)))
            } catch (e) {
                console.error(`  ! tenant ${t.tenantCode || t.dbName} skipped: ${e.message}`)
            }
        }
    }

    reports.forEach(print)

    const totalCreated = reports.reduce((s, r) => s + r.createdCalendars.length, 0)
    const totalStamped = reports.reduce((s, r) => s + r.stampedHolidays.length, 0)
    console.log(`\n${APPLY ? 'Created' : 'Would create'} ${totalCreated} default calendar(s); ${APPLY ? 'stamped' : 'would stamp'} ${totalStamped} holiday(s).`)
    if (!APPLY && (totalCreated || totalStamped)) console.log('Re-run with --apply once the list above looks right.')

    await mongoose.disconnect()
}

run().catch(async (e) => {
    console.error(e)
    try { await mongoose.disconnect() } catch { /* already down */ }
    process.exit(1)
})
