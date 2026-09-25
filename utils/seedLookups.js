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

    // Grievance categories — SLA + confidentiality default + escalation path live in
    // `metadata`, per GRIEVANCE_MODULE_PLAN.md §2.2/§2.3. `escalationPath` starts empty here
    // (DigitalBrandAI-wide seed cannot know an org's role/user structure); an org configures its own
    // path via PUT /grievance/config/categories/:code, which is a per-org override of this row.
    // POSH's 720h resolveBy ≈ 30 days reflects the statutory 90-day inquiry window WITH
    // margin — it is a configured SLA, not a legal deadline (say so in the UI, not just here).
    { domain: "grievance.category", code: "workplace_conduct", label: "Workplace Conduct",       sortOrder: 10, metadata: { respondByHours: 24, resolveByHours: 120, isConfidential: false, escalationPath: [] } },
    { domain: "grievance.category", code: "harassment_posh",   label: "Harassment / POSH",       sortOrder: 20, metadata: { respondByHours: 8,  resolveByHours: 720, isConfidential: true,  escalationPath: [] } },
    { domain: "grievance.category", code: "discrimination",    label: "Discrimination",          sortOrder: 30, metadata: { respondByHours: 24, resolveByHours: 240, isConfidential: true,  escalationPath: [] } },
    { domain: "grievance.category", code: "salary_payment",    label: "Salary / Payment",        sortOrder: 40, metadata: { respondByHours: 24, resolveByHours: 120, isConfidential: false, escalationPath: [] } },
    { domain: "grievance.category", code: "leave_attendance",  label: "Leave & Attendance",      sortOrder: 50, metadata: { respondByHours: 48, resolveByHours: 120, isConfidential: false, escalationPath: [] } },
    { domain: "grievance.category", code: "facilities",        label: "Facilities / Infrastructure", sortOrder: 60, metadata: { respondByHours: 48, resolveByHours: 168, isConfidential: false, escalationPath: [] } },
    { domain: "grievance.category", code: "manager_behaviour", label: "Manager Behaviour",       sortOrder: 70, metadata: { respondByHours: 24, resolveByHours: 240, isConfidential: true,  escalationPath: [] } },
    { domain: "grievance.category", code: "policy_violation",  label: "Policy Violation",        sortOrder: 80, metadata: { respondByHours: 24, resolveByHours: 168, isConfidential: false, escalationPath: [] } },
    { domain: "grievance.category", code: "whistleblower",     label: "Whistleblower / Fraud",   sortOrder: 90, metadata: { respondByHours: 8,  resolveByHours: 720, isConfidential: true,  escalationPath: [] } },
    { domain: "grievance.category", code: "other",             label: "Other",                   sortOrder: 99, metadata: { respondByHours: 48, resolveByHours: 168, isConfidential: false, escalationPath: [] } },

    // Grievance resolution outcomes — display/grouping only (not branched on in code), so a
    // Lookup domain rather than a schema enum, same rule as categories.
    { domain: "grievance.resolution", code: "upheld_action_taken",  label: "Upheld — Action Taken",       sortOrder: 10 },
    { domain: "grievance.resolution", code: "upheld_warning_issued", label: "Upheld — Warning Issued",     sortOrder: 20 },
    { domain: "grievance.resolution", code: "not_upheld",           label: "Not Upheld / No Violation Found", sortOrder: 30 },
    { domain: "grievance.resolution", code: "mediated_resolved",    label: "Mediated / Resolved Amicably", sortOrder: 40 },
    { domain: "grievance.resolution", code: "policy_clarified",     label: "Policy Clarified — No Further Action", sortOrder: 50 },
    { domain: "grievance.resolution", code: "withdrawn_by_raiser",  label: "Withdrawn by Raiser",          sortOrder: 60 },
    { domain: "grievance.resolution", code: "other",                label: "Other",                        sortOrder: 99 },

    // Asset categories — depreciationYears/isRecoverableAtExit live in `metadata`, per
    // ASSETS_HELPDESK_MODULE_PLAN.md §A2/§A4.1. An org overrides/extends via
    // PUT /asset/config/categories/:code, same per-org-override-of-a-seed-row pattern as
    // grievance.category above. Years are a reasonable IT-asset-register default, not a
    // statutory depreciation schedule (§A4.2 says so explicitly) — an org changes them freely.
    { domain: "asset.category", code: "it_equipment",   label: "IT Equipment (Laptop/Desktop)", sortOrder: 10, metadata: { depreciationYears: 3, isRecoverableAtExit: true } },
    { domain: "asset.category", code: "mobile_device",  label: "Mobile / SIM",                  sortOrder: 20, metadata: { depreciationYears: 2, isRecoverableAtExit: true } },
    { domain: "asset.category", code: "furniture",      label: "Furniture",                     sortOrder: 30, metadata: { depreciationYears: 7, isRecoverableAtExit: false } },
    { domain: "asset.category", code: "vehicle",        label: "Vehicle",                       sortOrder: 40, metadata: { depreciationYears: 8, isRecoverableAtExit: true } },
    { domain: "asset.category", code: "access_card",    label: "Access Card / ID / Keys",       sortOrder: 50, metadata: { depreciationYears: 1, isRecoverableAtExit: true } },
    { domain: "asset.category", code: "tools_equipment",label: "Tools / Equipment",              sortOrder: 60, metadata: { depreciationYears: 5, isRecoverableAtExit: true } },
    { domain: "asset.category", code: "other",          label: "Other",                          sortOrder: 99, metadata: { depreciationYears: 5, isRecoverableAtExit: true } },

    // Asset condition — display/grouping only (not branched on in code), so a Lookup domain
    // rather than a schema enum, same rule as grievance.resolution above.
    { domain: "asset.condition", code: "new",     label: "New",     sortOrder: 10 },
    { domain: "asset.condition", code: "good",    label: "Good",    sortOrder: 20 },
    { domain: "asset.condition", code: "fair",    label: "Fair",    sortOrder: 30 },
    { domain: "asset.condition", code: "poor",    label: "Poor",    sortOrder: 40 },
    { domain: "asset.condition", code: "damaged", label: "Damaged", sortOrder: 50 },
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
