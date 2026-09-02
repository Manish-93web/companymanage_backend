import { EmployeeShift } from "../models/EmployeeShift.model.js";
import { ShiftSchedule } from "../models/ShiftSchedule.model.js";
import { getLockedMonthSet, splitIntoMonthChunks } from "./shiftRosterLock.js";

// Mirrors EmployeeShift.model.js's getShiftForDate() rotation match, but works off an
// already-loaded assignment and returns only the shift ObjectId (no per-day Shift
// lookup) — needed here because generation walks every day of a range for every
// assignment, and only the ObjectId is ever stored on ShiftSchedule.shiftID.
// See Docs/SHIFT_HOW_IT_WORKS.md §3-4.
export const resolveAssignmentShiftId = (assignment, date) => {
    if (assignment.assignmentType !== 'Rotating' || !assignment.rotationPattern?.length) {
        return assignment.shiftID;
    }

    const daysSinceStart = Math.floor((date - new Date(assignment.effectiveFrom)) / (1000 * 60 * 60 * 24));
    const weekNumber = Math.floor(daysSinceStart / 7) % (assignment.rotationCycleWeeks || 4) + 1;
    const dayOfWeek = date.getDay();

    const pattern = assignment.rotationPattern.find(p =>
        p.weekNumber === weekNumber && p.daysOfWeek?.includes(dayOfWeek)
    );

    return pattern?.shiftID || assignment.shiftID;
};

// Regenerates non-override ShiftSchedule rows for every active EmployeeShift assignment
// overlapping [startDate, endDate], rotation-aware AND roster-lock-aware (a Locked month
// is left completely untouched — see Docs/SHIFT_HOW_IT_WORKS.md §10). Shared by the manual
// "Generate Schedule" endpoint (ShiftSchedule.controller.js) and the nightly auto-rotation
// cron (services/shiftRotationScheduler.js) — see Docs/SHIFT_HOW_IT_WORKS.md §7.
export const generateShiftSchedules = async (orgID, startDate, endDate, { createdBy, createdByType } = {}) => {
    // orgID === "All" (Admin, no org filter) can span many orgs, and roster locks are
    // per-org — recurse once per distinct org found in range so every other org (and the
    // per-org lock logic below) stays simple and single-org.
    if (orgID === "All") {
        const distinctOrgIDs = await EmployeeShift.distinct('organizationID', {
            isActive: true,
            effectiveFrom: { $lte: endDate },
            $or: [{ effectiveTo: null }, { effectiveTo: { $gte: startDate } }]
        });
        let generated = 0, totalProcessed = 0;
        for (const oid of distinctOrgIDs) {
            const r = await generateShiftSchedules(oid, startDate, endDate, { createdBy, createdByType });
            generated += r.generated;
            totalProcessed += r.totalProcessed;
        }
        return { generated, totalProcessed };
    }

    const lockedMonthSet = await getLockedMonthSet(orgID, startDate, endDate);

    const assignments = await EmployeeShift.find({
        organizationID: orgID,
        isActive: true,
        effectiveFrom: { $lte: endDate },
        $or: [
            { effectiveTo: null },
            { effectiveTo: { $gte: startDate } }
        ]
    });

    const schedulesToCreate = [];
    for (const assignment of assignments) {
        let iterDate = new Date(Math.max(startDate, assignment.effectiveFrom));
        iterDate.setUTCHours(0, 0, 0, 0);

        const limitDate = assignment.effectiveTo ? new Date(Math.min(endDate, assignment.effectiveTo)) : endDate;
        limitDate.setUTCHours(0, 0, 0, 0);

        while (iterDate <= limitDate) {
            const monthKey = `${iterDate.getUTCFullYear()}-${iterDate.getUTCMonth() + 1}`;
            if (!lockedMonthSet.has(monthKey)) {
                const shiftID = resolveAssignmentShiftId(assignment, iterDate);
                if (shiftID) {
                    schedulesToCreate.push({
                        employeeID: assignment.employeeID,
                        organizationID: assignment.organizationID,
                        date: new Date(iterDate),
                        shiftID,
                        isOverride: false,
                        status: "Scheduled",
                        createdBy: createdBy || null,
                        createdByType: createdByType || "HumanResources",
                        notes: "Auto-generated from assignment"
                    });
                }
            }
            iterDate.setUTCDate(iterDate.getUTCDate() + 1);
        }
    }

    let generatedCount = 0;
    if (schedulesToCreate.length > 0) {
        // Delete only within UNLOCKED month chunks — a Locked month's existing rows are
        // left exactly as they are, not wiped-and-not-replaced.
        const chunks = splitIntoMonthChunks(startDate, endDate, lockedMonthSet);
        for (const chunk of chunks) {
            if (chunk.locked) continue;
            await ShiftSchedule.deleteMany({
                organizationID: orgID,
                date: { $gte: chunk.start, $lte: chunk.end },
                $or: [
                    { isOverride: false },
                    { isOverride: { $exists: false } }
                ]
            });
        }

        const result = await ShiftSchedule.bulkCreateSchedules(schedulesToCreate);
        generatedCount = result.insertedCount || result.length || 0;
    }

    return { generated: generatedCount, totalProcessed: schedulesToCreate.length };
};
