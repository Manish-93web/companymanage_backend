import { Lookup } from "../models/Lookup.model.js"

// Seeds the system-default Lookup entries that controllers/utilities depend on
// out of the box. Admins can disable but not delete these (controller enforces).
//
// To extend: add to the SEED array — or better, let an admin add new rows via UI.
// New code domains are free to ship more seeds here.

const SEED = [
    // F1 eligibility — units used by `eligibilityRule.offsetUnit` and addOffset() in eligibilityResolver.js
    { domain: "leave.eligibility.unit", code: "days",   label: "Days",   sortOrder: 10 },
    { domain: "leave.eligibility.unit", code: "weeks",  label: "Weeks",  sortOrder: 20 },
    { domain: "leave.eligibility.unit", code: "months", label: "Months", sortOrder: 30 },
    { domain: "leave.eligibility.unit", code: "years",  label: "Years",  sortOrder: 40 },

    // F2 plan-assignment rule operators — must match the switch in leavePlanResolver.evaluateCondition
    { domain: "leave.assignment.operator", code: "equals",     label: "Equals",     sortOrder: 10 },
    { domain: "leave.assignment.operator", code: "notEquals",  label: "Not Equals", sortOrder: 20 },
    { domain: "leave.assignment.operator", code: "in",         label: "In list",    sortOrder: 30 },
    { domain: "leave.assignment.operator", code: "notIn",      label: "Not in list", sortOrder: 40 },
    { domain: "leave.assignment.operator", code: "exists",     label: "Has any value", sortOrder: 50 },
    { domain: "leave.assignment.operator", code: "notExists",  label: "Empty", sortOrder: 60 },

    // F3 manual leave adjustment reason categories — admins can extend with their own
    { domain: "leave.adjustment.reason", code: "correction",         label: "Data Correction",          sortOrder: 10 },
    { domain: "leave.adjustment.reason", code: "compensation",       label: "Compensation",             sortOrder: 20 },
    { domain: "leave.adjustment.reason", code: "excess-leave",       label: "Excess Leave",             sortOrder: 30 },
    { domain: "leave.adjustment.reason", code: "policy-change",      label: "Policy Change",            sortOrder: 40 },
    { domain: "leave.adjustment.reason", code: "opening-balance",    label: "Opening Balance Setup",    sortOrder: 50 },
    { domain: "leave.adjustment.reason", code: "year-end-cf",        label: "Year-End Carry Forward",   sortOrder: 60 },
    { domain: "leave.adjustment.reason", code: "bulk-import",        label: "Bulk Import",              sortOrder: 70 },
    { domain: "leave.adjustment.reason", code: "other",              label: "Other",                    sortOrder: 99 },
]

export const seedLookups = async () => {
    try {
        let added = 0
        let kept = 0
        for (const row of SEED) {
            const existing = await Lookup.findOne({
                domain: row.domain,
                code: row.code,
                organizationID: null
            })
            if (existing) {
                // Promote to system seed if it wasn't (handles lookups manually created by admin
                // before this seed shipped, with the same code).
                if (!existing.isSystemSeed) {
                    existing.isSystemSeed = true
                    await existing.save()
                }
                kept++
            } else {
                await Lookup.create({
                    ...row,
                    isSystemSeed: true,
                    isActive: true,
                    organizationID: null
                })
                added++
            }
        }
        console.log(`[SEED] Lookups: ${added} added, ${kept} kept`)
        return { success: true, added, kept }
    } catch (error) {
        console.error("[SEED] Lookup seed failed:", error)
        return { success: false, error: error.message }
    }
}
