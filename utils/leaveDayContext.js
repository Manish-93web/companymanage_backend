import { WorkingHours } from "../models/WorkingHours.model.js"
import { getHolidaysForEmployee, getOrgHolidaysInRange } from "./holidayResolver.js"

/**
 * The non-working-day context a leave calculation needs: which days are holidays for
 * THIS employee, the employee/org docs to resolve weekly-offs from (per-day, so a
 * mid-range effective-dated weekly-off change resolves correctly on each side of the
 * boundary — see utils/weeklyOffs.js resolveWeeklyOffsForDate), and whether the
 * sandwich rule applies.
 *
 * ⚠️ THIS FUNCTION EXISTED TWICE — byte-identical copies in Leave.controller.js and
 * utils/workflowHandlers.js. Phase 1 of this build lost a day to exactly that shape
 * (a fix applied to one copy of the relieve cascade while the other kept the bug), so
 * the two were merged here rather than both being edited for holiday calendars.
 * Leave approval reaches the same maths through either path; they must not diverge.
 *
 * Holidays resolve on the employee's OWN calendar. Employee-level weekly offs still
 * beat the org's WorkingHours config, unchanged — that precedence now lives inside
 * getWeeklyOffTypeForEmployee, which every consumer of employeeSource/orgSource calls.
 *
 * Returns `employeeSource`/`orgSource` (NOT a flat `weeklyOffs` array) deliberately: a
 * flat array can only hold ONE rule set, which cannot represent "Sunday off through
 * 15 Aug, Tuesday off from 16 Aug" — every consumer must resolve per-day instead.
 */
export const getHolidaysAndWeeklyOffs = async (orgID, startDate, endDate, employee) => {
    // Pass the leave's org explicitly: a deputed employee's leave is evaluated against
    // the org running the leave, which may not be the org on their own record.
    const holidays = employee?._id
        ? await getHolidaysForEmployee(
            {
                _id: employee._id,
                organizationID: orgID || employee.organizationID,
                department: employee.department,
                designation: employee.designation,
                workLocation: employee.workLocation,
            },
            startDate,
            endDate
        )
        : await getOrgHolidaysInRange(orgID, startDate, endDate)

    // Still fetched for the policy flags even when the employee overrides weekly offs.
    const workingHours = await WorkingHours.getActiveConfig(orgID)
    const sandwichRuleEnabled = workingHours?.sandwichRuleEnabled || false

    return { holidays, employeeSource: employee, orgSource: workingHours, sandwichRuleEnabled }
}
