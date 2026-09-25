import cron from 'node-cron';
import { Employee } from '../models/Employee.model.js';
import { Attendance } from '../models/Attendance.model.js';
import { Organization } from '../models/Organization.model.js';
import { NotificationConfig } from '../models/NotificationConfig.model.js';
import { AppNotification } from '../models/AppNotification.model.js';
import NotificationService from '../utils/NotificationService.js';
import { attendanceTrackedFilter } from '../utils/attendanceExemption.js';
import PushDispatcher from '../utils/PushDispatcher.js';
import { computeMileageForEmployees } from '../utils/mileageCalculator.js';
import { computeMonthlyAttendanceForEmployees } from '../utils/monthlyAttendanceEngine.js';
import { isFullWeeklyOff, resolveWeeklyOffsForDate } from '../utils/weeklyOffs.js';
import { sweepAllTenants } from '../utils/tenantSweep.js';
import { resolveAssignmentShiftId } from '../utils/shiftScheduleGenerator.js';

// IST-safe start-of-day. Returns a Date representing 00:00:00 IST for the given
// day, REGARDLESS of server timezone. Critical because production servers often
// run UTC; using `setHours(0,0,0,0)` directly there would shift everything 5h30m.
//
// Strategy:
//   1. Render the input as "M/D/YYYY" in IST  → e.g. "5/29/2026"
//   2. Append " 00:00:00 GMT+0530" to lock it to IST midnight
//   3. Parse — result is the correct UTC instant for IST midnight on that day
const normalizeDate = (d) => {
    const istDateStr = new Date(d).toLocaleDateString('en-US', { timeZone: 'Asia/Kolkata' });
    return new Date(`${istDateStr} 00:00:00 GMT+0530`);
};

// IST-safe day name (Sunday/Monday/.../Saturday) for the given date.
// Avoids server-local `getDay()` which can disagree with IST near midnight on UTC hosts.
const istDayName = (d) => {
    return new Date(d).toLocaleDateString('en-US', { timeZone: 'Asia/Kolkata', weekday: 'long' });
};

// ── Job 1: Attendance Missing (Daily 10 AM IST) ───────────────────────────
// Finds employees who didn't check in yesterday (excluding leaves, holidays, weekly-offs)
// Creates aggregated notification per manager: "3 employees missed check-in"
const runAttendanceMissingJob = async () => {
    try {
        const yesterday = new Date();
        yesterday.setDate(yesterday.getDate() - 1);
        const yesterdayNorm = normalizeDate(yesterday);
        const dayStr = yesterdayNorm.toISOString().slice(0, 10);

        // Get all orgs with this feature enabled
        const configs = await NotificationConfig.find({ 'attendanceMissing.enabled': true }).lean();
        const enabledOrgIds = configs.map(c => c.organizationID.toString());

        if (!enabledOrgIds.length) return;

        // Get all active employees in enabled orgs. Attendance-exempt people
        // (owners/directors/management) are never chased for a punch the system
        // does not expect from them.
        const employees = await Employee.find({
            organizationID: { $in: enabledOrgIds },
            status: "Active",
            ...attendanceTrackedFilter()
        }).select("_id firstname lastname organizationID reportingManagerIDs weeklyOffs weeklyOffVersions department designation workLocation").lean();

        if (!employees.length) return;

        // Get all attendance for yesterday
        const empIds = employees.map(e => e._id);
        const attendanceYesterday = await Attendance.find({
            employee: { $in: empIds },
            date: { $gte: yesterdayNorm, $lt: new Date(yesterdayNorm.getTime() + 86400000) }
        }).select("employee").lean();

        const presentIds = new Set(attendanceYesterday.map(a => a.employee.toString()));

        // Filter out employees on leave, holiday, or weekly-off yesterday
        const { Leave } = await import('../models/Leave.model.js');
        const { buildHolidayIndex } = await import('../utils/holidayResolver.js');

        // Approved leaves covering yesterday
        const onLeave = await Leave.find({
            employee: { $in: empIds },
            status: 'Approved',
            startdate: { $lte: yesterdayNorm },
            enddate: { $gte: yesterdayNorm }
        }).select('employee').lean();
        const onLeaveIds = new Set(onLeave.map(l => (l.employee?._id || l.employee).toString()));

        // Holidays yesterday — resolved per EMPLOYEE, not per org.
        const yesterdayEnd = new Date(yesterdayNorm.getTime() + 86400000 - 1);
        const holidayIndex = await buildHolidayIndex(employees, yesterdayNorm, yesterdayEnd);

        // Weekly-off check — IST day name (server may be UTC)
        const yesterdayDayName = istDayName(yesterday);

        const missing = employees.filter(e => {
            const eid = e._id.toString();
            if (presentIds.has(eid)) return false; // checked in
            if (onLeaveIds.has(eid)) return false; // on approved leave
            if (holidayIndex.holidayOn(e._id, yesterdayNorm)) return false; // holiday on this employee's own calendar
            // Weekly-off check — frequency-aware (a "2nd, 4th Saturday" employee is only
            // skipped on those Saturdays) and Full-only (half week-off = working day).
            if (isFullWeeklyOff(yesterday, resolveWeeklyOffsForDate(e, yesterday))) return false;
            return true;
        });

        if (!missing.length) return;

        // Group by reporting managers for aggregated notifications
        const byManager = {};
        for (const emp of missing) {
            const managers = emp.reportingManagerIDs || [];
            if (managers.length === 0) continue;
            for (const mgrId of managers) {
                const key = mgrId.toString();
                if (!byManager[key]) byManager[key] = [];
                byManager[key].push(emp);
            }
        }

        // Send aggregated notifications per manager
        for (const [mgrId, emps] of Object.entries(byManager)) {
            const names = emps.slice(0, 3).map(e => e.firstname).join(", ");
            const more = emps.length > 3 ? ` +${emps.length - 3} more` : "";

            await NotificationService.emit({
                type: "attendanceMissing",
                orgID: emps[0].organizationID,
                title: `${emps.length} employee(s) missed check-in`,
                body: `${names}${more} didn't check in on ${new Date(yesterdayNorm).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}`,
                recipients: [{ user: mgrId }],
                link: "/attendances",
                priority: "normal",
                expiresAt: new Date(Date.now() + 7 * 86400000), // expires in 7 days
            });
        }

        console.log(`[NotifCron] Attendance missing: ${missing.length} employees, ${Object.keys(byManager).length} managers notified`);
    } catch (error) {
        console.error("[NotifCron] Attendance missing error:", error.message);
    }
};

// ── Job 2: Probation Alert (Daily 9 AM IST) ───────────────────────────────
// Finds employees whose probation ends within N days → notifies HR
const runProbationAlertJob = async () => {
    try {
        const { Probation } = await import('../models/Probation.model.js');
        const configs = await NotificationConfig.find({ 'probationAlert.enabled': true }).lean();

        for (const config of configs) {
            const daysBefore = config.probationAlert?.daysBefore || 7;
            const targetDate = new Date();
            targetDate.setDate(targetDate.getDate() + daysBefore);

            // ⚠️ THIS QUERY USED TO FILTER ON `endDate`, WHICH THE MODEL DOES NOT HAVE.
            // Mongo matches nothing when a field is absent from every document, so this
            // alert has never once fired — silently, because a cron that finds nothing
            // looks exactly like a cron with nothing to find. The field is
            // `probationEndDate`, and for an EXTENDED probation the date that matters is
            // `extendedUntil`. $expr + $ifNull is what lets one query mean "whichever of
            // the two is in force" instead of two passes that can disagree.
            const probations = await Probation.find({
                organizationID: config.organizationID,
                status: { $in: ['On-Probation', 'Extended'] },
                $expr: {
                    $and: [
                        { $lte: [{ $ifNull: ['$extendedUntil', '$probationEndDate'] }, targetDate] },
                        { $gte: [{ $ifNull: ['$extendedUntil', '$probationEndDate'] }, new Date()] },
                    ],
                },
            }).populate('employee', 'firstname lastname').lean();

            if (!probations.length) continue;

            // `roles` was schema-only until now — this job always notified every HR in the
            // org regardless of what was configured. It now honours the chosen audience
            // (HR / Admin / Owner), resolved through the same helper the WhatsApp digest
            // uses so the audience keys mean one thing across the app.
            //
            // requirePhone:false because this is an IN-APP notification: a recipient with no
            // contactnumber still has an inbox, and the digest's phone-required default would
            // silently drop them.
            //
            // Empty/absent `roles` keeps the old "every HR" behaviour, so no org that never
            // configured this sees a change.
            let recipients;
            const wantRoles = Array.isArray(config.probationAlert?.roles) ? config.probationAlert.roles : [];
            if (wantRoles.length) {
                const { resolveOrgWideRecipients } = await import('../utils/digestRecipients.js');
                const { sanitizeAudienceRoles } = await import('../config/digestAudiences.js');
                const roles = sanitizeAudienceRoles(wantRoles);
                if (!roles.length) continue;   // configured, but every key was unknown
                const people = await resolveOrgWideRecipients(
                    config.organizationID, roles, {}, { requirePhone: false }
                );
                recipients = people.map(r => ({ user: r.userId })).filter(r => r.user);
            } else {
                const { HumanResources } = await import('../models/HR.model.js');
                const hrs = await HumanResources.find({ organizationID: config.organizationID }).select("_id").lean();
                recipients = hrs.map(h => ({ user: h._id }));
            }
            if (!recipients.length) continue;

            const names = probations.slice(0, 3).map(p => p.employee?.firstname || "?").join(", ");
            const more = probations.length > 3 ? ` +${probations.length - 3} more` : "";

            await NotificationService.emit({
                type: "probationAlert",
                orgID: config.organizationID,
                title: `${probations.length} probation(s) ending soon`,
                body: `${names}${more} — probation ends within ${daysBefore} days`,
                recipients,
                link: "/probation",
                priority: "high",
                expiresAt: new Date(Date.now() + daysBefore * 86400000),
                aggregationKey: `probation_${config.organizationID}_${new Date().toISOString().slice(0, 7)}`,
            });
        }

        console.log("[NotifCron] Probation alert job completed");
    } catch (error) {
        console.error("[NotifCron] Probation alert error:", error.message);
    }
};

// ── Job 3: Birthday Wishes (Daily 8 AM IST) ───────────────────────────────
const runBirthdayJob = async () => {
    try {
        // Birthday feature requires DOB field on Employee — skip if not available
        // This is a placeholder for when DOB is added to Employee model
        console.log("[NotifCron] Birthday job skipped (DOB field not in Employee model yet)");
    } catch (error) {
        console.error("[NotifCron] Birthday error:", error.message);
    }
};

// ── Helpers ────────────────────────────────────────────────────────────────
// Pre-check: skip emit if a notification with this aggKey already exists today.
// Prevents re-pushing on every cron tick.
const isAlreadyNotified = async (aggKey) => {
    if (!aggKey) return false;
    const existing = await AppNotification.findOne({ aggregationKey: aggKey, isActive: true }).select("_id").lean();
    return !!existing;
};

// Parse "HH:mm" → total minutes since midnight
const parseClockMinutes = (hhmm) => {
    if (!hhmm || typeof hhmm !== 'string') return null;
    const [h, m] = hhmm.split(':').map(Number);
    if (Number.isNaN(h) || Number.isNaN(m)) return null;
    return h * 60 + m;
};

// "HH:mm" (24h, as shifts store it) → "10:00 AM" for anything a human reads.
const formatClock12 = (hhmm) => {
    const mins = parseClockMinutes(hhmm);
    if (mins === null) return hhmm || '-';
    const h24 = Math.floor(mins / 60) % 24;
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
    return `${String(h12).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')} ${h24 < 12 ? 'AM' : 'PM'}`;
};

// Get current "minutes since midnight" in IST regardless of server timezone
const nowMinutesIST = () => {
    const now = new Date();
    const ist = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
    return ist.getHours() * 60 + ist.getMinutes();
};

// ── Job 5: Check-in Reminder (every 5 min) ─────────────────────────────────
// For each org with checkinReminder enabled, finds shifts whose startTime
// falls in [now + minutesBefore, now + minutesBefore + 5min), notifies employees
// who haven't checked in yet today (not on leave / holiday / weekly-off).
const runCheckinReminderJob = async () => {
    try {
        const { Shift } = await import('../models/Shift.model.js');
        const { EmployeeShift } = await import('../models/EmployeeShift.model.js');
        const { WorkingHours } = await import('../models/WorkingHours.model.js');

        const configs = await NotificationConfig.find({ 'checkinReminder.enabled': true }).lean();
        if (!configs.length) return;

        const todayNorm = normalizeDate(new Date());
        const tomorrowNorm = new Date(todayNorm.getTime() + 86400000);
        const todayStr = todayNorm.toISOString().slice(0, 10);
        const nowMin = nowMinutesIST();
        const todayDayName = istDayName(new Date());

        const { buildHolidayIndex } = await import('../utils/holidayResolver.js');

        for (const config of configs) {
            const minutesBefore = config.checkinReminder?.minutesBefore || 15;
            const targetMin = nowMin + minutesBefore;

            // remind: empId -> start-time label (collected from shift path + org-default fallback)
            const remind = new Map();

            // All active shift assignments today (used both to notify shift employees and to
            // EXCLUDE them from the org-default fallback).
            const allAssignments = await EmployeeShift.find({
                organizationID: config.organizationID,
                isActive: true,
                effectiveFrom: { $lte: todayNorm },
                $or: [{ effectiveTo: null }, { effectiveTo: { $gte: todayNorm } }]
            }).select("employeeID shiftID assignmentType effectiveFrom effectiveTo rotationPattern rotationCycleWeeks").lean();
            const shiftAssignedSet = new Set(allAssignments.map(a => a.employeeID.toString()));

            // ── (a) Shift-assigned employees whose TODAY's shift (rotation-aware — a
            // Rotating assignment's static base shift is not necessarily today's shift,
            // see Docs/SHIFT_HOW_IT_WORKS.md §3) starts in [targetMin, targetMin+5) ──
            const shifts = await Shift.find({ organizationID: config.organizationID }).select("_id startTime").lean();
            const matchingSet = new Set(shifts.filter(s => {
                const sMin = parseClockMinutes(s.startTime);
                return sMin !== null && sMin >= targetMin && sMin < targetMin + 5;
            }).map(s => s._id.toString()));
            if (matchingSet.size) {
                for (const a of allAssignments) {
                    const todaysShiftId = resolveAssignmentShiftId(a, todayNorm)?.toString();
                    if (!todaysShiftId || !matchingSet.has(todaysShiftId)) continue;
                    const sh = shifts.find(s => s._id.toString() === todaysShiftId);
                    remind.set(a.employeeID.toString(), sh?.startTime || "your shift");
                }
            }

            // ── (b) Org-default fallback: shift-LESS employees, using WorkingHours.dayStartTime ──
            const wh = await WorkingHours.getActiveConfig(config.organizationID);
            const dayStartMin = parseClockMinutes(wh?.dayStartTime);
            if (dayStartMin !== null && dayStartMin >= targetMin && dayStartMin < targetMin + 5) {
                const orgEmps = await Employee.find({
                    organizationID: config.organizationID,
                    status: "Active",
                    ...attendanceTrackedFilter(wh)
                }).select("_id").lean();
                for (const e of orgEmps) {
                    const id = e._id.toString();
                    if (shiftAssignedSet.has(id)) continue; // has a shift → handled by (a)
                    if (!remind.has(id)) remind.set(id, wh.dayStartTime);
                }
            }

            if (!remind.size) continue;
            const empIds = [...remind.keys()];

            // Filter: already checked in?
            const checkedIn = await Attendance.find({
                employee: { $in: empIds },
                date: { $gte: todayNorm, $lt: tomorrowNorm }
            }).select("employee").lean();
            const checkedInSet = new Set(checkedIn.map(a => a.employee.toString()));

            // Filter: on approved leave today?
            const { Leave } = await import('../models/Leave.model.js');
            const onLeave = await Leave.find({
                employee: { $in: empIds },
                status: 'Approved',
                startdate: { $lte: todayNorm },
                enddate: { $gte: todayNorm }
            }).select('employee').lean();
            const onLeaveSet = new Set(onLeave.map(l => l.employee.toString()));

            // Filter: weekly-off / holiday?
            const employees = await Employee.find({
                _id: { $in: empIds },
                status: "Active",
                ...attendanceTrackedFilter()
            }).select("_id firstname weeklyOffs weeklyOffVersions organizationID department designation workLocation").lean();

            // Per-EMPLOYEE holiday check (was a per-org early skip — wrong once a
            // department can have no holiday while the rest of the org does).
            const holidayIndex = await buildHolidayIndex(employees, todayNorm, todayNorm);

            for (const emp of employees) {
                const eid = emp._id.toString();
                if (checkedInSet.has(eid)) continue;
                if (onLeaveSet.has(eid)) continue;
                if (holidayIndex.holidayOn(emp._id, todayNorm)) continue;
                // Frequency-aware + Full-only (half week-off employees still get the reminder).
                if (isFullWeeklyOff(new Date(), resolveWeeklyOffsForDate(emp, new Date()))) continue;

                const aggKey = `checkinReminder_${eid}_${todayStr}`;
                if (await isAlreadyNotified(aggKey)) continue;

                const startTime = remind.get(eid) || "your shift";
                await NotificationService.emit({
                    type: "checkinReminder",
                    orgID: config.organizationID,
                    title: `Check-in in ${minutesBefore} min`,
                    body: `Your shift starts at ${startTime}. Don't forget to check in.`,
                    recipients: [{ user: emp._id, userType: "Employee" }],
                    link: "/attendances",
                    priority: "high",
                    aggregationKey: aggKey,
                    expiresAt: tomorrowNorm,
                });
            }
        }
    } catch (error) {
        console.error("[NotifCron] Check-in reminder error:", error.message);
    }
};

// ── Job 6: Check-out Reminder (every 5 min) ────────────────────────────────
// For each org with checkoutReminder enabled, finds shifts whose endTime
// falls in [now - minutesAfter, now - minutesAfter + 5min), notifies employees
// who checked in but haven't checked out yet.
const runCheckoutReminderJob = async () => {
    try {
        const { Shift } = await import('../models/Shift.model.js');
        const { EmployeeShift } = await import('../models/EmployeeShift.model.js');
        const { WorkingHours } = await import('../models/WorkingHours.model.js');

        const configs = await NotificationConfig.find({ 'checkoutReminder.enabled': true }).lean();
        if (!configs.length) return;

        const todayNorm = normalizeDate(new Date());
        const tomorrowNorm = new Date(todayNorm.getTime() + 86400000);
        const todayStr = todayNorm.toISOString().slice(0, 10);
        const nowMin = nowMinutesIST();

        for (const config of configs) {
            const minutesAfter = config.checkoutReminder?.minutesAfter || 0;
            const targetMin = nowMin - minutesAfter;

            const remind = new Map(); // empId -> end-time label

            const allAssignments = await EmployeeShift.find({
                organizationID: config.organizationID,
                isActive: true,
                effectiveFrom: { $lte: todayNorm },
                $or: [{ effectiveTo: null }, { effectiveTo: { $gte: todayNorm } }]
            }).select("employeeID shiftID assignmentType effectiveFrom effectiveTo rotationPattern rotationCycleWeeks").lean();
            const shiftAssignedSet = new Set(allAssignments.map(a => a.employeeID.toString()));

            // ── (a) Shift-assigned employees whose TODAY's shift (rotation-aware, see
            // Docs/SHIFT_HOW_IT_WORKS.md §3) ends in [targetMin, targetMin+5) ──
            const shifts = await Shift.find({ organizationID: config.organizationID }).select("_id endTime").lean();
            const matchingSet = new Set(shifts.filter(s => {
                const eMin = parseClockMinutes(s.endTime);
                return eMin !== null && eMin >= targetMin && eMin < targetMin + 5;
            }).map(s => s._id.toString()));
            if (matchingSet.size) {
                for (const a of allAssignments) {
                    const todaysShiftId = resolveAssignmentShiftId(a, todayNorm)?.toString();
                    if (!todaysShiftId || !matchingSet.has(todaysShiftId)) continue;
                    const sh = shifts.find(s => s._id.toString() === todaysShiftId);
                    remind.set(a.employeeID.toString(), sh?.endTime || "your shift end");
                }
            }

            // ── (b) Org-default fallback: shift-LESS employees, using WorkingHours.dayEndTime ──
            const wh = await WorkingHours.getActiveConfig(config.organizationID);
            const dayEndMin = parseClockMinutes(wh?.dayEndTime);
            if (dayEndMin !== null && dayEndMin >= targetMin && dayEndMin < targetMin + 5) {
                const orgEmps = await Employee.find({
                    organizationID: config.organizationID,
                    status: "Active",
                    ...attendanceTrackedFilter(wh)
                }).select("_id").lean();
                for (const e of orgEmps) {
                    const id = e._id.toString();
                    if (shiftAssignedSet.has(id)) continue;
                    if (!remind.has(id)) remind.set(id, wh.dayEndTime);
                }
            }

            if (!remind.size) continue;
            const empIds = [...remind.keys()];

            // Need: checked-in BUT not checked-out yet
            const attendance = await Attendance.find({
                employee: { $in: empIds },
                date: { $gte: todayNorm, $lt: tomorrowNorm }
            }).select("employee checkInTime checkOutTime").lean();

            const pendingCheckout = attendance.filter(a => a.checkInTime && !a.checkOutTime);
            if (!pendingCheckout.length) continue;

            for (const att of pendingCheckout) {
                const eid = att.employee.toString();
                const aggKey = `checkoutReminder_${eid}_${todayStr}`;
                if (await isAlreadyNotified(aggKey)) continue;

                const endTime = remind.get(eid) || "your shift end";
                await NotificationService.emit({
                    type: "checkoutReminder",
                    orgID: config.organizationID,
                    title: `Don't forget to check out`,
                    body: `Your shift ended at ${endTime}. Tap to check out.`,
                    recipients: [{ user: att.employee, userType: "Employee" }],
                    link: "/attendances",
                    priority: "normal",
                    aggregationKey: aggKey,
                    expiresAt: tomorrowNorm,
                });
            }
        }
    } catch (error) {
        console.error("[NotifCron] Check-out reminder error:", error.message);
    }
};

// ── Job 7: Pending Approval Escalation (Daily 11 AM IST) ──────────────────
// Finds leaves stuck in "Pending" >24h → re-pings the manager (aggregated).
const runPendingApprovalEscalationJob = async () => {
    try {
        const { Leave } = await import('../models/Leave.model.js');
        const cutoff = new Date(Date.now() - 24 * 3600 * 1000);
        const todayStr = new Date().toISOString().slice(0, 10);

        const stuck = await Leave.find({
            status: 'Pending',
            createdAt: { $lte: cutoff }
        }).populate('employee', 'firstname lastname reportingManagerIDs organizationID').lean();

        if (!stuck.length) return;

        // Group by reporting manager
        const byManager = {};
        for (const lv of stuck) {
            const managers = lv.employee?.reportingManagerIDs || [];
            for (const mgrId of managers) {
                const key = mgrId.toString();
                if (!byManager[key]) byManager[key] = { items: [], orgID: lv.employee?.organizationID };
                byManager[key].items.push(lv);
            }
        }

        for (const [mgrId, { items, orgID }] of Object.entries(byManager)) {
            const oldestDays = Math.floor((Date.now() - new Date(items[items.length - 1].createdAt).getTime()) / 86400000);
            await NotificationService.emit({
                type: "leaveApplied",
                orgID,
                title: `${items.length} leave approval(s) pending`,
                body: `Oldest waiting ${oldestDays} day(s). Tap to review.`,
                recipients: [{ user: mgrId, userType: "Employee" }],
                link: "/leaves/approvals",
                priority: "high",
                aggregationKey: `leaveEscalation_${mgrId}_${todayStr}`,
                expiresAt: new Date(Date.now() + 7 * 86400000),
            });
        }

        console.log(`[NotifCron] Pending approval escalation: ${stuck.length} leaves, ${Object.keys(byManager).length} managers pinged`);
    } catch (error) {
        console.error("[NotifCron] Pending approval escalation error:", error.message);
    }
};

// ── Job 7c: Workflow SLA Escalation (Daily 11 AM IST) ─────────────────────
// Widens who can act on a stale ApprovalWorkflow stage (any event — Leave, Loan,
// Resignation, Expense, Balance-Adjustment, anything future) per each stage's own opt-in
// escalateAfterDays/escalateTo config. Never auto-approves anything, just adds a reviewer
// once the SLA lapses. Distinct from Job 7 above, which only re-reminds the SAME manager on
// the legacy Leave.status path and never touches WorkflowInstance at all — see
// Docs/APPROVAL_WORKFLOW_ESCALATION_AND_QUORUM_PLAN.md.
const runWorkflowEscalationSweepJob = async () => {
    try {
        const { escalateStaleInstances } = await import('../utils/workflowEngine.js');
        const count = await escalateStaleInstances();
        if (count) console.log(`[NotifCron] Workflow SLA escalation: ${count} instance(s) escalated`);
    } catch (error) {
        console.error("[NotifCron] Workflow SLA escalation error:", error.message);
    }
};

// ── Job 7b: Regularization Reminder → the EMPLOYEE (every 5 min, org-scheduled) ──
//
// "You were marked Absent on the 12th and you only punched IN on the 15th — raise a
// regularization before payroll runs."
//
// The day list comes from utils/monthlyAttendanceEngine.js rather than from raw
// Attendance rows. That is the whole point: the engine has ALREADY resolved approved
// leave, holidays, weekly-offs (including half week-offs and frequency rules), manual
// status overrides, shift assignments and attendance exemption into a per-day status.
// Re-deriving any of that here would eventually disagree with the attendance grid the
// employee is looking at, and chase them for a day they were legitimately off.
//
// A day qualifies when, inside the lookback window and before today:
//   • status is "Absent"                                  (includeAbsent), or
//   • status is Present/Half-Day but a punch is missing   (includeMissingPunch)
// …and no RegularizationRequest already exists for that employee+date.
//
// WHEN it runs is entirely the org's choice (Sidebar Config → Notification Settings):
//   daysOfMonth   which days to chase on — empty = every day, [25, 28] = payroll cut-off only
//   sendAt        clock time, IST
//   lookbackDays  how far back to scan
//
// Runs every 5 minutes and fires only inside the 5-minute window containing the org's
// `sendAt`, the same way the WhatsApp attendance digest schedules itself. The per-employee
// aggregation key makes a second tick on the same day a no-op, so a restart mid-window
// cannot double-send.
const REGULARIZABLE_PUNCH_STATUSES = new Set(['Present', 'Half-Day']);

const runRegularizationReminderJob = async () => {
    try {
        const configs = await NotificationConfig.find({ 'regularizationReminder.enabled': true }).lean();
        if (!configs.length) return;

        const nowMin = nowMinutesIST();
        // Day-of-month must be read in IST too — at 00:05 IST the UTC date is still yesterday,
        // so a bare `new Date().getDate()` would chase on the wrong day for early sendAt times.
        const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
        const dayOfMonth = istNow.getUTCDate();
        const todayStr = istNow.toISOString().slice(0, 10);

        const { RegularizationRequest } = await import('../models/RegularizationRequest.model.js');

        for (const config of configs) {
            const rc = config.regularizationReminder || {};

            const days = Array.isArray(rc.daysOfMonth) ? rc.daysOfMonth : [];
            if (days.length && !days.includes(dayOfMonth)) continue;

            const sendMin = parseClockMinutes(rc.sendAt || '10:00');
            if (sendMin === null) continue;
            if (nowMin < sendMin || nowMin >= sendMin + 5) continue;

            const lookback = Math.min(Math.max(Number(rc.lookbackDays) || 30, 1), 120);
            // The window ENDS yesterday: today is still in progress, and a check-out that
            // has not happened yet is not a missing punch.
            const windowEnd = normalizeDate(new Date(Date.now() - 86400000));
            const windowStart = normalizeDate(new Date(windowEnd.getTime() - (lookback - 1) * 86400000));

            const employees = await Employee.find({
                organizationID: config.organizationID,
                status: 'Active',
                ...attendanceTrackedFilter(),
            }).select('_id firstname lastname empCode contactnumber whatsappOptIn organizationID weeklyOffs weeklyOffVersions department designation').lean();
            if (!employees.length) continue;

            // Fills the WhatsApp template's TEXT header, so each branch of a group company
            // announces itself rather than a generic product name.
            const orgDoc = await Organization.findById(config.organizationID).select('name').lean();
            const companyName = orgDoc?.name || 'Your Company';

            // The engine works a calendar month at a time; a 30-day window normally spans two.
            //
            // The month must be read in IST, not from getUTCMonth(). normalizeDate() returns
            // IST midnight, which is 18:30 UTC on the PREVIOUS day — so on 1 July IST,
            // getUTCMonth() would say June and July's days would never be computed.
            const istMonthKey = (t) => {
                const [m, , y] = new Date(t)
                    .toLocaleDateString('en-US', { timeZone: 'Asia/Kolkata' })
                    .split('/');
                return `${y}-${Number(m)}`;
            };
            const months = new Set();
            for (let t = windowStart.getTime(); t <= windowEnd.getTime(); t += 86400000) {
                months.add(istMonthKey(t));
            }
            months.add(istMonthKey(windowEnd.getTime()));   // guard the inclusive upper bound

            const openDaysByEmployee = new Map();   // empId → [Date, ...]
            for (const key of months) {
                const [y, m] = key.split('-').map(Number);
                const { results } = await computeMonthlyAttendanceForEmployees(employees, m, y);
                for (const r of results) {
                    const empId = String(r.employee._id);
                    for (const d of r.dailyAttendance || []) {
                        const t = normalizeDate(d.date).getTime();
                        if (t < windowStart.getTime() || t > windowEnd.getTime()) continue;

                        const isAbsent = d.status === 'Absent';
                        const isMissingPunch = REGULARIZABLE_PUNCH_STATUSES.has(d.status)
                            && (!d.firstIn || !d.lastOut);

                        if (!(isAbsent && rc.includeAbsent !== false) &&
                            !(isMissingPunch && rc.includeMissingPunch !== false)) continue;

                        if (!openDaysByEmployee.has(empId)) openDaysByEmployee.set(empId, []);
                        openDaysByEmployee.get(empId).push(normalizeDate(d.date));
                    }
                }
            }
            if (!openDaysByEmployee.size) continue;

            // Drop days the employee has ALREADY raised — including Rejected ones. A rejected
            // request means HR has looked at that day and decided; chasing it again is noise.
            //
            // The bounds are deliberately WIDER than the window by a day on each side.
            // Calendar dates are stored at UTC midnight while `windowStart/End` are IST
            // midnight (= 18:30 UTC the day before), so exact bounds would silently drop the
            // requests raised on the window's own edge days. The normalized key set below does
            // the precise matching; this query only has to avoid missing rows.
            const existing = await RegularizationRequest.find({
                employeeID: { $in: [...openDaysByEmployee.keys()] },
                date: {
                    $gte: new Date(windowStart.getTime() - 86400000),
                    $lte: new Date(windowEnd.getTime() + 2 * 86400000),
                },
            }).select('employeeID date').lean();
            const alreadyRaised = new Set(
                existing.map(r => `${r.employeeID}_${normalizeDate(r.date).getTime()}`)
            );

            const empById = new Map(employees.map(e => [String(e._id), e]));
            const waItems = [];
            let notified = 0, totalOpenDays = 0;

            for (const [empId, dates] of openDaysByEmployee) {
                const open = dates
                    .filter(d => !alreadyRaised.has(`${empId}_${d.getTime()}`))
                    .sort((a, b) => a - b);
                if (!open.length) continue;

                const emp = empById.get(empId);
                if (!emp) continue;

                const aggKey = `regReminder_${empId}_${todayStr}`;
                if (await isAlreadyNotified(aggKey)) continue;

                const fmt = (d) => d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
                const shown = open.slice(0, 5).map(fmt);
                const dateList = shown.join(', ') + (open.length > 5 ? ` +${open.length - 5} more` : '');

                await NotificationService.emit({
                    type: 'regularizationReminder',
                    orgID: config.organizationID,
                    title: `${open.length} day(s) need regularization`,
                    body: `${dateList} — marked absent or missing a punch. Raise a regularization request before payroll is processed.`,
                    recipients: [{ user: emp._id, userType: 'Employee' }],
                    link: '/dashboard/regularization',
                    relatedModel: 'RegularizationRequest',
                    priority: 'normal',
                    aggregationKey: aggKey,
                    expiresAt: new Date(Date.now() + 7 * 86400000),
                });

                notified++;
                totalOpenDays += open.length;

                if (emp.contactnumber && emp.whatsappOptIn !== false) {
                    waItems.push({
                        to: emp.contactnumber,
                        employeeID: emp._id,
                        recipientType: 'Employee',
                        dedupKey: aggKey,
                        ctx: {
                            companyName,
                            name: [emp.firstname, emp.lastname].filter(Boolean).join(' ').trim() || 'there',
                            count: open.length,
                            // Full list — the template formatter caps it at Meta's parameter limit.
                            dates: open.map(fmt),
                        },
                    });
                }
            }

            if (waItems.length) {
                await NotificationService.sendWhatsAppBulk({
                    orgID: config.organizationID,
                    event: 'regularizationReminder',
                    items: waItems,
                });
            }

            // The employee raises the request, but HR owns the payroll cut-off — they need to
            // know how much is still open. Opt-in, because some orgs already watch the list.
            if (rc.notifyApprovers && notified > 0) {
                const { HumanResources } = await import('../models/HR.model.js');
                const hrs = await HumanResources.find({ organizationID: config.organizationID })
                    .select('_id').lean();
                if (hrs.length) {
                    await NotificationService.emit({
                        type: 'regularizationReminder',
                        orgID: config.organizationID,
                        title: `${totalOpenDays} day(s) still unregularized`,
                        body: `${notified} employee(s) have absent or missing-punch days with no regularization request. Tap to review.`,
                        recipients: hrs.map(h => ({ user: h._id })),
                        link: '/dashboard/regularization',
                        priority: 'high',
                        aggregationKey: `regReminderHR_${config.organizationID}_${todayStr}`,
                        expiresAt: new Date(Date.now() + 7 * 86400000),
                    });
                }
            }

            console.log(`[NotifCron] Regularization reminder: org ${config.organizationID} — ${notified} employee(s), ${totalOpenDays} open day(s), ${waItems.length} WhatsApp`);
        }
    } catch (error) {
        console.error("[NotifCron] Regularization reminder error:", error.message);
    }
};

// ── Job 8: Holiday Tomorrow Reminder (Daily 6 PM IST) ─────────────────────
// Heads-up to active employees who have a holiday tomorrow on their OWN resolved
// calendar — a department calendar's holiday must not ping employees outside that
// department, and an org-default holiday must still reach every descendant that has
// no more specific override.
const runHolidayTomorrowJob = async () => {
    try {
        const { Holiday } = await import('../models/Holiday.model.js');
        const { buildHolidayIndex } = await import('../utils/holidayResolver.js');
        const { fetchDescendantOrganizationIds } = await import('../utils/hierarchy.js');
        const tomorrowNorm = normalizeDate(new Date(Date.now() + 86400000));
        const dayAfterNorm = new Date(tomorrowNorm.getTime() + 86400000);
        const tomorrowStr = tomorrowNorm.toISOString().slice(0, 10);

        const holidays = await Holiday.find({
            date: { $gte: tomorrowNorm, $lt: dayAfterNorm }
        }).select('name organizationID date').lean();

        if (!holidays.length) return;

        // Scope the employee fetch to the holidays' own orgs + descendants (an
        // org-default holiday cascades down; a named calendar's assignment can only
        // reach employees inside that same tree) rather than every tenant employee.
        const holidayOrgIDs = [...new Set(holidays.map(h => h.organizationID?.toString()).filter(Boolean))];
        const descendantLists = await Promise.all(holidayOrgIDs.map(id => fetchDescendantOrganizationIds(id)));
        const scopedOrgIDs = [...new Set([...holidayOrgIDs, ...descendantLists.flat().map(String)])];

        const employees = scopedOrgIDs.length
            ? await Employee.find({ organizationID: { $in: scopedOrgIDs }, status: "Active" })
                .select("_id organizationID department designation workLocation").lean()
            : [];

        const holidayIndex = await buildHolidayIndex(employees, tomorrowNorm, tomorrowNorm);

        // Invert: holidayID → recipients, by asking each employee's OWN resolved
        // holiday for tomorrow rather than trusting the holiday's own organizationID.
        const recipientsByHoliday = new Map();
        for (const emp of employees) {
            const hit = holidayIndex.holidayOn(emp._id, tomorrowNorm);
            if (!hit) continue;
            const key = hit._id.toString();
            if (!recipientsByHoliday.has(key)) recipientsByHoliday.set(key, []);
            recipientsByHoliday.get(key).push(emp._id);
        }

        let notifiedCount = 0;
        for (const h of holidays) {
            const recipients = recipientsByHoliday.get(h._id.toString()) || [];
            if (!recipients.length) continue;

            const aggKey = `holidayTomorrow_${h._id}_${tomorrowStr}`;
            if (await isAlreadyNotified(aggKey)) continue;

            await NotificationService.emit({
                type: "holidayTomorrow",
                orgID: h.organizationID,
                title: `Holiday Tomorrow 🎉`,
                body: `Enjoy your day off — ${h.name}`,
                recipients: recipients.map(id => ({ user: id, userType: "Employee" })),
                link: "/holiday",
                priority: "normal",
                aggregationKey: aggKey,
                expiresAt: dayAfterNorm,
            });
            notifiedCount++;
        }

        console.log(`[NotifCron] Holiday-tomorrow: ${notifiedCount} holiday(s) notified`);
    } catch (error) {
        console.error("[NotifCron] Holiday-tomorrow error:", error.message);
    }
};

// ── Job 9: Auto Travel-Claim Generation (1st of month, 3 AM IST) ──────────
// For each org opted into featuresConfig.autoTravelClaimEnabled, sums each field
// employee's GPS mileage for the just-finished month and drafts a Reimbursement
// claim (category "Travel", amount = km × the category's ratePerKm). Lands as
// Draft — the employee reviews/edits/submits through the normal Reimbursement
// flow; this never auto-submits into the approval workflow.
const runTravelClaimAutoGenJob = async () => {
    try {
        // Bucket-first (post-migration saves), falling back to the legacy field for
        // tenants not yet re-saved since the moduleToggles migration — see utils/orgFeatureToggles.js.
        const orgs = await Organization.find({ $or: [
            { 'featuresConfig.moduleToggles.autoTravelClaimEnabled': true },
            { 'featuresConfig.moduleToggles.autoTravelClaimEnabled': { $exists: false }, 'featuresConfig.autoTravelClaimEnabled': true },
        ] }).select('_id name').lean();
        if (!orgs.length) return;

        const { Reimbursement } = await import('../models/Reimbursement.model.js');
        const { ReimbursementCategory } = await import('../models/ReimbursementCategory.model.js');

        // Prior calendar month, IST-safe.
        const now = normalizeDate(new Date());
        const firstOfThisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
        const lastMonthEnd = new Date(firstOfThisMonth.getTime() - 86400000);
        const lastMonthStart = new Date(lastMonthEnd.getFullYear(), lastMonthEnd.getMonth(), 1);
        const monthLabel = lastMonthStart.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });

        let totalCreated = 0;
        for (const org of orgs) {
            const category = await ReimbursementCategory.findOne({
                name: 'Travel',
                ratePerKm: { $ne: null, $gt: 0 },
                $or: [{ organizationID: org._id }, { organizationID: null, isSystemDefault: true }],
            }).sort({ organizationID: -1 }); // org-specific override sorts before the null system-default
            if (!category) continue; // org hasn't configured a rate yet — nothing to generate

            const employees = await Employee.find({
                organizationID: org._id, status: 'Active', liveTrackingEnabled: true,
            }).select('_id firstname lastname empCode organizationID').lean();
            if (!employees.length) continue;

            const mileage = await computeMileageForEmployees(employees, lastMonthStart, lastMonthEnd);

            for (const row of mileage) {
                if (!row.totalDistanceKm || row.totalDistanceKm <= 0) continue;

                // Idempotent: skip if a system-generated Travel claim already exists for this
                // employee + month (natural key), so reruns/late server-restarts don't double-create.
                const exists = await Reimbursement.findOne({
                    employee: row.employee._id,
                    category: 'Travel',
                    createdOnBehalfByRole: 'System',
                    expenseDate: { $gte: lastMonthStart, $lte: lastMonthEnd },
                }).select('_id').lean();
                if (exists) continue;

                const amount = Math.round(row.totalDistanceKm * category.ratePerKm * 100) / 100;
                await Reimbursement.create({
                    employee: row.employee._id,
                    organizationID: org._id,
                    category: 'Travel',
                    title: `Travel Reimbursement — ${monthLabel}`,
                    amount,
                    description: `Auto-generated from GPS mileage: ${row.totalDistanceKm} km over ${row.daysActive} tracked day(s) in ${monthLabel} @ ₹${category.ratePerKm}/km.`,
                    expenseDate: lastMonthEnd,
                    status: 'Draft',
                    createdOnBehalfByRole: 'System',
                });
                totalCreated++;
            }
        }

        console.log(`[NotifCron] Travel-claim auto-gen: ${totalCreated} draft claim(s) created for ${monthLabel}`);
    } catch (error) {
        console.error("[NotifCron] Travel-claim auto-gen error:", error.message);
    }
};

// ── Job 10: Idle / Stationary Alert (every 15 min, working-hours gated) ───
// For each org opted into featuresConfig.idleTrackingAlertsEnabled, flags field
// employees whose last ~40 min of GPS pings show near-zero movement during their
// working hours — a manager-facing signal, not a punitive auto-action.
const runIdleTrackingAlertJob = async () => {
    try {
        // Bucket-first, legacy-fallback — see utils/orgFeatureToggles.js.
        const orgs = await Organization.find({ $or: [
            { 'featuresConfig.moduleToggles.idleTrackingAlertsEnabled': true },
            { 'featuresConfig.moduleToggles.idleTrackingAlertsEnabled': { $exists: false }, 'featuresConfig.idleTrackingAlertsEnabled': true },
        ] }).select('_id').lean();
        if (!orgs.length) return;

        const { isWithinWorkingHours } = await import('../controllers/Attendance.controller.js');
        const { calculateDistance } = await import('../utils/geocoding.js');
        const { LocationTracking } = await import('../models/LocationTracking.model.js');

        const IDLE_WINDOW_MS = 40 * 60 * 1000;
        const IDLE_DISTANCE_THRESHOLD_M = 50;
        const since = new Date(Date.now() - IDLE_WINDOW_MS);

        let alerted = 0;
        for (const org of orgs) {
            const employees = await Employee.find({
                organizationID: org._id, status: 'Active', liveTrackingEnabled: true,
            }).select('_id firstname lastname organizationID').lean();

            for (const emp of employees) {
                if (!(await isWithinWorkingHours(emp, org._id, new Date()))) continue;

                const pings = await LocationTracking.find({
                    employeeID: emp._id, timestamp: { $gte: since },
                }, 'lat lng timestamp').sort({ timestamp: 1 }).lean();
                if (pings.length < 2) continue; // not enough data to judge movement

                let maxDist = 0;
                for (let i = 1; i < pings.length; i++) {
                    const d = calculateDistance(pings[0].lat, pings[0].lng, pings[i].lat, pings[i].lng);
                    if (d > maxDist) maxDist = d;
                }
                if (maxDist > IDLE_DISTANCE_THRESHOLD_M) continue; // moved enough — not idle

                // One alert per employee per hour (rolling), not one per 15-min tick.
                const hourKey = new Date().toISOString().slice(0, 13);
                const aggKey = `idleAlert_${emp._id}_${hourKey}`;
                if (await isAlreadyNotified(aggKey)) continue;

                const { resolveEmployeeManagers } = await import('../utils/managerTeamScope.js');
                const { primaryIds, matrixIds } = await resolveEmployeeManagers(emp._id);
                const recipientIds = [...new Set([...primaryIds, ...matrixIds])];
                if (!recipientIds.length) continue;

                await NotificationService.emit({
                    type: "idleTrackingAlert",
                    orgID: org._id,
                    title: "Field employee inactive",
                    body: `${emp.firstname} ${emp.lastname || ''} hasn't moved in the last ${IDLE_WINDOW_MS / 60000} minutes.`,
                    recipients: recipientIds.map(id => ({ user: id })),
                    link: "/geo-management?tab=live",
                    relatedModel: "Employee",
                    relatedId: emp._id,
                    priority: "normal",
                    aggregationKey: aggKey,
                    expiresAt: new Date(Date.now() + 3600000),
                });
                alerted++;
            }
        }

        if (alerted) console.log(`[NotifCron] Idle-tracking alert: ${alerted} employee(s) flagged`);
    } catch (error) {
        console.error("[NotifCron] Idle-tracking alert error:", error.message);
    }
};

// ── Job 11: Missed Visit Sweep (Daily 8 PM IST) ───────────────────────────
// Visit-schedule adherence: a scheduled client visit that's still 'Scheduled'
// after its date has passed was never started — flip it to 'Missed' (an existing
// status in the model, previously never auto-applied) and let the employee's
// manager know, grouped like runAttendanceMissingJob.
const runMissedVisitCheckJob = async () => {
    try {
        const { VisitSchedule } = await import('../models/VisitSchedule.model.js');
        // Bucket-first, legacy-fallback — see utils/orgFeatureToggles.js.
        const enabledOrgs = await Organization.find({ $or: [
            { 'featuresConfig.moduleToggles.visitTrackingEnabled': true },
            { 'featuresConfig.moduleToggles.visitTrackingEnabled': { $exists: false }, 'featuresConfig.visitTrackingEnabled': true },
        ] }).select('_id').lean();
        if (!enabledOrgs.length) return;
        const enabledOrgIds = enabledOrgs.map(o => o._id);

        const todayStart = normalizeDate(new Date());
        const overdue = await VisitSchedule.find({
            status: 'Scheduled',
            scheduledDate: { $lt: todayStart },
        }).populate({ path: 'employeeID', select: 'firstname lastname organizationID reportingManagerIDs matrixManagerIDs', match: { organizationID: { $in: enabledOrgIds } } })
          .populate('clientLocationID', 'name');
        if (!overdue.length) return;

        // manager -> { orgID, items[] } (an employee's own org, not a global "first visit" org)
        const byManager = {};
        let flaggedCount = 0;
        for (const visit of overdue) {
            const emp = visit.employeeID; // null if match filter excluded (org not opted in)
            if (!emp) continue;

            visit.status = 'Missed';
            visit.autoFlagged = true;
            visit.autoFlagReason = visit.autoFlagReason
                ? `${visit.autoFlagReason}; Visit never started`
                : 'Visit never started';
            visit.verificationStatus = 'Flagged';
            await visit.save();
            flaggedCount++;

            const { primaryIds, matrixIds } = await resolveEmployeeManagersLazy(emp);
            for (const mgrId of [...new Set([...primaryIds, ...matrixIds])]) {
                if (!byManager[mgrId]) byManager[mgrId] = { orgID: emp.organizationID, items: [] };
                byManager[mgrId].items.push(`${emp.firstname} @ ${visit.clientLocationID?.name || 'client site'}`);
            }
        }
        if (!flaggedCount) return;

        const dayStr = todayStart.toISOString().slice(0, 10);
        for (const [mgrId, { orgID, items }] of Object.entries(byManager)) {
            const aggKey = `missedVisit_${mgrId}_${dayStr}`;
            if (await isAlreadyNotified(aggKey)) continue;
            const names = items.slice(0, 3).join(", ");
            const more = items.length > 3 ? ` +${items.length - 3} more` : "";

            await NotificationService.emit({
                type: "missedVisit",
                orgID,
                title: `${items.length} missed client visit(s)`,
                body: `${names}${more} — visit was never started.`,
                recipients: [{ user: mgrId }],
                link: "/geo-management?tab=reports",
                priority: "normal",
                aggregationKey: aggKey,
                expiresAt: new Date(Date.now() + 7 * 86400000),
            });
        }

        console.log(`[NotifCron] Missed-visit sweep: ${flaggedCount} visit(s) marked Missed`);
    } catch (error) {
        console.error("[NotifCron] Missed-visit sweep error:", error.message);
    }
};

// ── Job 12: Deputation Sweep (Daily 7 AM IST) ─────────────────────────────
// docs/DEPUTATION.md §6's three auto-transitions, replacing "expire when someone opens
// the list page" (§12.4 — closed here):
//   (a) PendingAcceptance whose startDate has arrived stays PENDING and alerts — a
//       deputation never activates itself without the host accepting.
//   (b) Active whose endDate has passed is auto-repatriated: Completed + repatriation
//       letter + notify, via the SAME side-effect helper `HandleRepatriateDeputation`
//       uses, so a manual and an automatic repatriation cannot produce different letters.
//   (c) Active whose endDate is exactly 30/15/7 days away gets a reminder.
// Deputation dates are stored at UTC midnight (§12.7), so "today" and the three
// look-ahead targets are built the same way — never server-local — to stay on the one
// bound utils/assignmentResolver.js already standardised on.
const runDeputationSweepJob = async () => {
    try {
        const { Deputation } = await import('../models/Deputation.model.js');
        const { fireDeputationRepatriationSideEffects } = await import('../controllers/Deputation.controller.js');
        const { notifyDeputationAcceptancePending, notifyDeputationExpiringSoon } = await import('../utils/deputationNotifier.js');

        const now = new Date();
        const todayUTC = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
        const todayStr = todayUTC.toISOString().slice(0, 10);
        const atUTCPlus = (days) => new Date(todayUTC.getTime() + days * 86400000);

        const loadEmployee = async (employeeID) =>
            Employee.findById(employeeID).select('firstname lastname empCode').lean();

        // ── (a) PendingAcceptance past its startDate — stays pending, alerts daily ──
        const stuckAccepting = await Deputation.find({
            status: 'PendingAcceptance',
            startDate: { $lte: todayUTC },
        }).populate('hostOrganizationID', 'name').populate('homeOrganizationID', 'name').lean();

        let stuckCount = 0;
        for (const dep of stuckAccepting) {
            const aggKey = `deputationStuckAccept_${dep._id}_${todayStr}`;
            if (await isAlreadyNotified(aggKey)) continue;
            const employee = await loadEmployee(dep.employee);
            if (!employee) continue;
            await notifyDeputationAcceptancePending({ dep, employee });
            stuckCount++;
        }

        // ── (b) Active past its endDate — auto-repatriate ──
        const overdue = await Deputation.find({
            status: 'Active',
            endDate: { $ne: null, $lt: todayUTC },
        }).populate('hostOrganizationID', 'name').populate('homeOrganizationID', 'name');

        let repatriatedCount = 0;
        for (const dep of overdue) {
            const employee = await loadEmployee(dep.employee);
            if (!employee) continue;
            // endDate already IS the real end here — nobody intervened, the planned date
            // simply arrived — so actualEndDate mirrors it exactly, same as the manual
            // repatriate endpoint does for an on-time completion.
            dep.actualEndDate = dep.endDate;
            dep.status = 'Completed';
            await dep.save();
            await fireDeputationRepatriationSideEffects({ dep: dep.toObject(), employee, actor: {} });
            repatriatedCount++;
        }

        // ── (c) Active, endDate exactly 30/15/7 days away — reminder ──
        const milestones = [30, 15, 7];
        const targetDates = milestones.map(atUTCPlus);
        const expiringSoon = await Deputation.find({
            status: 'Active',
            endDate: { $in: targetDates },
        }).populate('hostOrganizationID', 'name').populate('homeOrganizationID', 'name').lean();

        let reminderCount = 0;
        for (const dep of expiringSoon) {
            const daysLeft = milestones[targetDates.findIndex((d) => d.getTime() === new Date(dep.endDate).getTime())];
            const aggKey = `deputationExpiring_${dep._id}_${daysLeft}_${todayStr}`;
            if (await isAlreadyNotified(aggKey)) continue;
            const employee = await loadEmployee(dep.employee);
            if (!employee) continue;
            await notifyDeputationExpiringSoon({ dep, employee, daysLeft });
            reminderCount++;
        }

        if (stuckCount || repatriatedCount || reminderCount) {
            console.log(`[NotifCron] Deputation sweep: ${stuckCount} stuck-acceptance alert(s), ${repatriatedCount} auto-repatriated, ${reminderCount} expiry reminder(s)`);
        }
    } catch (error) {
        console.error("[NotifCron] Deputation sweep error:", error.message);
    }
};

// ── Job: Appraisal Deadline Reminders (Daily 9 AM IST) ─────────────────────
// Chases an employee whose self-assessment is still open as their cycle's
// selfAssessmentDeadline approaches, and a manager whose team review is still open as
// managerReviewDeadline approaches. Config-gated per org, off by default like every
// other opt-in reminder here. `scope: 'group'` lets one Group-level config also cover
// every descendant org's cycles — same split as whatsapp.attendanceDigest.scope.
export const runAppraisalDeadlineReminderJob = async () => {
    try {
        const { Appraisal } = await import('../models/Appraisal.model.js');
        const { AppraisalCycle } = await import('../models/AppraisalCycle.model.js');

        const configs = await NotificationConfig.find({ 'appraisalDeadlineReminder.enabled': true }).lean();
        if (!configs.length) return;

        const todayStart = normalizeDate(new Date());
        let reminderCount = 0;

        for (const config of configs) {
            const cfg = config.appraisalDeadlineReminder || {};
            const daysBefore = cfg.daysBefore || 3;

            // `roles` was schema-only until now. This reminder's recipients are inherently
            // per-person — the employee owes a self-assessment, their manager owes a review —
            // so `roles` selects WHICH of those two tiers gets reminded rather than naming an
            // org-wide audience the way probationAlert's does.
            //   []                       → both (every existing org: nothing changes)
            //   ["Employee"]             → self-assessment reminders only
            //   ["Manager"]              → manager-review reminders only
            const wantRoles = Array.isArray(cfg.roles) ? cfg.roles : [];
            const remindEmployee = !wantRoles.length || wantRoles.includes('Employee');
            const remindManager  = !wantRoles.length || wantRoles.includes('Manager');
            if (!remindEmployee && !remindManager) continue;   // enabled, but nobody selected
            const targetDayStart = new Date(todayStart.getTime() + daysBefore * 86400000);
            const targetDayEnd = new Date(targetDayStart.getTime() + 86400000);

            let orgIDs = [config.organizationID];
            if (cfg.scope === 'group') {
                const { fetchDescendantOrganizationIds } = await import('../utils/hierarchy.js');
                orgIDs = [config.organizationID, ...(await fetchDescendantOrganizationIds(config.organizationID))];
            }

            const cycles = await AppraisalCycle.find({
                organizationID: { $in: orgIDs },
                status: 'Active',
                $or: [
                    { selfAssessmentDeadline: { $gte: targetDayStart, $lt: targetDayEnd } },
                    { managerReviewDeadline: { $gte: targetDayStart, $lt: targetDayEnd } },
                ],
            }).lean();

            for (const cycle of cycles) {
                const selfDue = cycle.selfAssessmentDeadline && cycle.selfAssessmentDeadline >= targetDayStart && cycle.selfAssessmentDeadline < targetDayEnd;
                const mgrDue = cycle.managerReviewDeadline && cycle.managerReviewDeadline >= targetDayStart && cycle.managerReviewDeadline < targetDayEnd;

                if (selfDue && remindEmployee) {
                    const pending = await Appraisal.find({ appraisalCycleID: cycle._id, status: 'Self-Pending' })
                        .select('employeeID').lean();
                    for (const a of pending) {
                        const aggKey = `appraisalDeadlineSelf_${a._id}_${daysBefore}`;
                        if (await isAlreadyNotified(aggKey)) continue;
                        await NotificationService.emit({
                            type: 'appraisalDeadlineReminder',
                            orgID: cycle.organizationID,
                            title: 'Self-assessment due soon',
                            body: `Your self-assessment for ${cycle.name} is due in ${daysBefore} day(s).`,
                            recipients: [{ user: a.employeeID }],
                            link: '/dashboard/my-appraisal',
                            priority: 'high',
                            aggregationKey: aggKey,
                        });
                        reminderCount++;
                    }
                }

                if (mgrDue && remindManager) {
                    const pending = await Appraisal.find({ appraisalCycleID: cycle._id, status: 'Manager-Pending' })
                        .select('employeeSnapshot.reportingManagerID').lean();
                    // Group by manager so one manager with several reports gets one message.
                    const byManager = new Map();
                    for (const a of pending) {
                        const mgrID = a.employeeSnapshot?.reportingManagerID;
                        if (!mgrID) continue;
                        const key = String(mgrID);
                        if (!byManager.has(key)) byManager.set(key, { mgrID, count: 0 });
                        byManager.get(key).count++;
                    }
                    for (const { mgrID, count } of byManager.values()) {
                        const aggKey = `appraisalDeadlineMgr_${mgrID}_${cycle._id}_${daysBefore}`;
                        if (await isAlreadyNotified(aggKey)) continue;
                        await NotificationService.emit({
                            type: 'appraisalDeadlineReminder',
                            orgID: cycle.organizationID,
                            title: `${count} manager review(s) due soon`,
                            body: `${count} team appraisal review(s) for ${cycle.name} are due in ${daysBefore} day(s).`,
                            recipients: [{ user: mgrID }],
                            link: '/dashboard/team-appraisals',
                            priority: 'high',
                            aggregationKey: aggKey,
                        });
                        reminderCount++;
                    }
                }
            }
        }

        if (reminderCount) console.log(`[NotifCron] Appraisal deadline reminders: ${reminderCount} sent`);
    } catch (error) {
        console.error("[NotifCron] Appraisal deadline reminder error:", error.message);
    }
};

// Lazy-import wrapper — managerTeamScope is only needed by a couple of jobs.
const resolveEmployeeManagersLazy = async (employeeOrId) => {
    const { resolveEmployeeManagers } = await import('../utils/managerTeamScope.js');
    return resolveEmployeeManagers(employeeOrId);
};

// ── Job 11: WhatsApp Attendance Digest (every 5 min, per SHIFT) ────────────
// Sends management (HR / Reporting Manager / Admin / Owner, per the org's chosen audience)
// one WhatsApp message PER SHIFT listing that shift's Present / Absent / Week-Off / On-Leave.
//
// Why per shift, not one daily report: an org may run a 10:00 AM and a 12:00 PM shift. A single
// org-wide cutoff would list the 12:00 PM staff as absent at 10:xx — before their day has even
// begun. Each shift is therefore evaluated against ITS OWN start time, and its message fires at
//   shift start + absent-cutoff + digestDelayMinutes
// where the absent-cutoff comes from the SAME grace-band policy attendance and payroll use, so
// the digest can never contradict the payslip.
//
// Employees with no shift assignment are handled as one extra batch keyed off the org's
// WorkingHours.dayStartTime (hierarchy-aware via getActiveConfig — a child company inherits the
// group's config).
// Cross-PROCESS claim for a billable digest send. `WhatsAppLog.exists(dedupKey)` alone is
// check-then-act: on 22-07 the local dev server and production both ticked at 13:00:01, both saw
// no row (the log write is fire-and-forget, it lands seconds later), and every recipient got the
// digest twice. An insert with `_id = dedupKey` is atomic — exactly one process wins; the loser
// gets E11000 and skips. Rows expire after 7 days via TTL. If the lock infra itself errors we
// send anyway (the exists() pre-check already passed) — a rare duplicate beats a silent no-send.
//
// Keyed by DATABASE NAME, not a single boolean: this job now runs once per tenant database
// (sweepAllTenants), and `WhatsAppLog.db` resolves to a different connection per tenant. A bare
// `let ensured = false` would have latched true on whichever database happened to sweep first —
// the shared DB, ordinarily — and every dedicated tenant's `whatsappdigestlocks` collection would
// never get its TTL index, so its lock rows would accumulate forever instead of expiring in 7 days.
const _digestLockTTLEnsuredDbs = new Set();
const claimDigestSend = async (WhatsAppLog, dedupKey) => {
    try {
        const col = WhatsAppLog.db.collection("whatsappdigestlocks");
        const dbKey = WhatsAppLog.db.name;
        if (!_digestLockTTLEnsuredDbs.has(dbKey)) {
            _digestLockTTLEnsuredDbs.add(dbKey);
            col.createIndex({ createdAt: 1 }, { expireAfterSeconds: 7 * 86400 }).catch(() => {});
        }
        await col.insertOne({ _id: dedupKey, createdAt: new Date() });
        return true;
    } catch (e) {
        if (e?.code === 11000) return false; // another process already claimed this send
        return true;
    }
};

// Exported so it can be invoked directly when verifying a config change, instead of waiting
// for the org's send moment to come round.
export const runAttendanceDigestJob = async () => {
    try {
        const configs = await NotificationConfig.find({ 'whatsapp.attendanceDigest.enabled': true }).lean();
        if (!configs.length) return;

        const { Shift } = await import('../models/Shift.model.js');
        const { EmployeeShift } = await import('../models/EmployeeShift.model.js');
        const { WorkingHours } = await import('../models/WorkingHours.model.js');
        const { getOrgHolidaysInRange } = await import('../utils/holidayResolver.js');
        const { Leave } = await import('../models/Leave.model.js');
        const { WhatsAppLog } = await import('../models/WhatsAppLog.model.js');
        const { resolveAbsentCutoffMinutes } = await import('../utils/graceBands.js');
        const { isWeeklyOffForEmployee } = await import('../utils/monthlyAttendanceEngine.js');
        const { ON_LEAVE_STATUSES, buildOnLeaveStatusResolverForEmployees } = await import('../utils/leaveStatus.js');
        const { resolveOrgWideRecipients, resolveManagerRecipients } = await import('../utils/digestRecipients.js');
        const { sanitizeAudienceRoles, MANAGER_AUDIENCE } = await import('../config/digestAudiences.js');

        const todayNorm = normalizeDate(new Date());
        const tomorrowNorm = new Date(todayNorm.getTime() + 86400000);
        // IST calendar date. NOT todayNorm.toISOString() — todayNorm is an IST-midnight INSTANT
        // (18:30 UTC the day before), so serialising it stamped the dedup key with YESTERDAY's
        // date. It still deduped correctly (same offset every day) but the keys read wrong.
        const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
        const nowMin = nowMinutesIST();
        // "21 Jul 2026 — status as @ 12:15 PM". The snapshot time matters: a shift's digest goes
        // out right after its own grace window, so a reader must know the lists are as-of that
        // moment, not end-of-day. Always IST — the server may well be on UTC. en-US, not en-GB,
        // because en-GB renders lowercase "pm".
        const timeLabel = new Date().toLocaleTimeString('en-US', {
            hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata',
        });
        // Kept SEPARATE — the v2 template has its own date and time variables, while v1 wants them
        // as one string. The template's build() joins them for v1, so the job stays shape-agnostic.
        const dateLabel = todayNorm.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
        // Weekly-off is decided with the SAME UTC-midnight convention as monthlyAttendanceEngine
        // (`new Date(Date.UTC(y, m-1, d))`), whose matchesWeeklyOff reads the weekday via local
        // getDay(). `todayNorm` is an IST-midnight INSTANT (18:30 UTC the day before) — feeding that
        // to getDay() on a UTC server would yield the previous day. So build today's IST calendar
        // date and re-anchor it to UTC midnight for the weekly-off check only.
        const [istY, istM, istD] = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).split('-').map(Number);
        const weekOffDate = new Date(Date.UTC(istY, istM - 1, istD));

        for (const config of configs) {
            const orgID = config.organizationID;
            const orgIdStr = orgID.toString();

            // This is a whole-company management summary, not a per-employee message —
            // "a holiday means there is nothing to report" only holds for the org's
            // DEFAULT calendar (what most of the company is on). A department with its
            // own named calendar taking a local day off must not go silent for
            // everyone else; the digest still sends and reports them as expected.
            const orgHolidaysToday = await getOrgHolidaysInRange(orgID, todayNorm, todayNorm);
            const hasOrgWideHoliday = orgHolidaysToday.some(h => !h.calendarID || h.isSystemDefault);
            if (hasOrgWideHoliday) continue;

            const roles = sanitizeAudienceRoles(config.whatsapp?.attendanceDigest?.roles || []);
            if (!roles.length) continue; // enabled but no audience picked → nothing to do
            // Optional per-role narrowing (specific HR/Admin/Owner). Empty/absent = everyone.
            const recipientsByRole = config.whatsapp?.attendanceDigest?.recipientsByRole || {};

            const org = await Organization.findById(orgID).select('name whatsappEnabled').lean();
            if (!org?.whatsappEnabled) continue; // paid-channel master switch
            const companyName = org.name || 'Your Company';

            const wh = await WorkingHours.getActiveConfig(orgID);

            // "company" = this org's own employees, buckets grouped by SHIFT.
            // "group"   = this org + every descendant in ONE message, buckets grouped by COMPANY —
            //             for verticals (e.g. Tweak NCR: 0 own employees, 3 branches) so the owner
            //             reads one Tweak summary instead of one message per branch. A vertical
            //             using "group" keeps its branches' own digests OFF (the UI enforces it).
            const digestCfg = config.whatsapp?.attendanceDigest || {};
            const scope = digestCfg.scope === 'group' ? 'group' : 'company';
            let orgNameById = null;
            let empOrgFilter = orgID;
            if (scope === 'group') {
                const { fetchDescendantOrganizationIds } = await import('../utils/hierarchy.js');
                const treeIds = [orgID, ...(await fetchDescendantOrganizationIds(orgID))];
                const orgDocs = await Organization.find({ _id: { $in: treeIds } }).select('name').lean();
                orgNameById = new Map(orgDocs.map(o => [o._id.toString(), o.name || 'Company']));
                empOrgFilter = { $in: treeIds };
            }

            // Every active employee in scope, with the fields the classification + lists need.
            // Attendance-exempt people are left out of the roster entirely: they are not
            // expected to punch, so listing them under "Absent" would send the owner a
            // daily message naming themselves and their own management team as absentees.
            const employees = await Employee.find({
                organizationID: empOrgFilter,
                status: 'Active',
                ...attendanceTrackedFilter(wh),
            }).select('_id firstname lastname weeklyOffs weeklyOffVersions reportingManagerIDs matrixManagerIDs organizationID').lean();
            if (!employees.length) continue;

            const empById = new Map(employees.map(e => [e._id.toString(), e]));

            // Shift assignments effective today → employee ↔ shift.
            //
            // Matched by EMPLOYEE, not by organizationID: in a group, the shift roster is often
            // maintained once on the holding company while the employees sit in the branch orgs
            // (and a deputed employee's assignment can likewise live under another org). Filtering
            // assignments by organizationID silently found none in that setup, so every employee
            // fell into the single org-default batch and the digest stopped being per-shift.
            // The employee list is already scoped to this org, so this cannot leak across tenants.
            const assignments = await EmployeeShift.find({
                employeeID: { $in: employees.map(e => e._id) },
                isActive: true,
                effectiveFrom: { $lte: todayNorm },
                $or: [{ effectiveTo: null }, { effectiveTo: { $gte: todayNorm } }]
            }).select('employeeID shiftID').lean();

            // Resolve the shifts those assignments point at — again not by organizationID, or a
            // parent-owned shift would come back empty and drop the batch.
            const shiftIds = [...new Set(assignments.map(a => a.shiftID?.toString()).filter(Boolean))];
            const shifts = shiftIds.length ? await Shift.find({ _id: { $in: shiftIds } }).lean() : [];
            const shiftById = new Map(shifts.map(s => [s._id.toString(), s]));

            // employee → the shift they work today. Shift-less employees fall back to the org's
            // own day-start, labelled "General", so they are never dropped from the summary.
            const shiftOfEmp = new Map();
            for (const a of assignments) {
                const empId = a.employeeID?.toString();
                const shift = shiftById.get(a.shiftID?.toString());
                if (!empId || !shift || !empById.has(empId)) continue;
                shiftOfEmp.set(empId, {
                    name: shift.shiftName || 'Shift',
                    startTime: shift.startTime,
                    doc: shift,
                });
            }
            const GENERAL = { name: 'General', startTime: wh?.dayStartTime || '', doc: null };
            const shiftFor = (empId) => shiftOfEmp.get(empId) || GENERAL;

            // ONE message per org per day, at the clock time the org chose — not one per shift.
            // Management asked for a single summary at a time they pick; the per-shift split now
            // lives INSIDE the message (each bucket is grouped by shift) instead of producing a
            // separate WhatsApp message trickling in after every shift's grace window.
            const sendAtMin = parseClockMinutes(digestCfg.sendAt || '13:00');
            if (sendAtMin === null) continue;
            // Fire on the first tick AT OR AFTER the chosen time — never before it. Testing
            // "is sendAt within the next 5 minutes" instead sent a 15:47 digest on the 15:45 tick,
            // i.e. up to 4 minutes early, which reads wrong when the message stamps its own time.
            if (!(nowMin >= sendAtMin && nowMin < sendAtMin + 5)) continue;

            // Per-EMPLOYEE, not per-org: an employee deputed into this org is governed by their
            // `leavePolicyOrgID`, which may run a different leaveApprovalMode than `orgID`.
            const onLeaveStatusesFor = await buildOnLeaveStatusResolverForEmployees(employees, todayNorm);

            {
                // Idempotency — this send is billable, so an overlapping tick, a restart, or a
                // second app instance must not charge the org twice.
                const dedupKey = `waDigest:${orgIdStr}:${todayStr}`;
                if (await WhatsAppLog.exists({ dedupKey })) continue; // cheap pre-check
                if (!(await claimDigestSend(WhatsAppLog, dedupKey))) continue; // atomic cross-process claim

                const allIds = employees.map(e => e._id);
                const [attendance, leaves] = await Promise.all([
                    Attendance.find({
                        employee: { $in: allIds },
                        date: { $gte: todayNorm, $lt: tomorrowNorm },
                    }).select('employee').lean(),
                    Leave.find({
                        // Superset at the DB; narrowed per employee when building `onLeaveIds`
                        // below, since the status set is now per-employee.
                        employee: { $in: allIds },
                        status: { $in: ON_LEAVE_STATUSES },
                        // Overlap against the IST day range, NOT a point compare. Leaves are stored
                        // at UTC midnight (e.g. 18T00:00Z) while todayNorm is IST midnight
                        // (17T18:30Z); `startdate <= todayNorm` would miss a leave that STARTS today
                        // and wrongly bucket that employee as Absent. Mirrors the attendance range.
                        startdate: { $lt: tomorrowNorm },
                        enddate: { $gte: todayNorm },
                    }).select('employee status').lean(),
                ]);
                const checkedIn = new Set(attendance.map(a => a.employee.toString()));
                const onLeaveIds = new Set(
                    leaves
                        .map(l => [(l.employee?._id || l.employee).toString(), l.status])
                        .filter(([empId, status]) => onLeaveStatusesFor(empId).includes(status))
                        .map(([empId]) => empId)
                );

                // Classify. Precedence mirrors the attendance engine: Week-Off > Leave >
                // Present (has a check-in) > Absent.
                const buckets = { present: [], absent: [], weekOff: [], onLeave: [] };
                for (const emp of employees) {
                    const id = emp._id.toString();
                    let bucket;
                    if (isWeeklyOffForEmployee(weekOffDate, emp, wh)) bucket = 'weekOff';
                    else if (onLeaveIds.has(id)) bucket = 'onLeave';
                    else if (checkedIn.has(id)) bucket = 'present';
                    else bucket = 'absent';
                    buckets[bucket].push(emp);
                }

                // Has this employee's shift finished its grace window? Before that moment nobody
                // may be read as "absent" — their group label gets "(yet to start)" appended.
                const empShiftDue = (emp) => {
                    const s = shiftFor(emp._id.toString());
                    const startMin = parseClockMinutes(s.startTime);
                    return startMin === null ? true : (startMin + resolveAbsentCutoffMinutes(wh, s.doc)) <= nowMin;
                };
                // A bucket becomes [{shift: label, names}]. The label is the SHIFT for a company
                // digest (ordered as the day runs) and the COMPANY for a group digest (ordered
                // alphabetically). "yet to start" groups always sink to the end.
                const groupsOf = (list, { flagNotStarted = false } = {}) => {
                    const by = new Map();
                    for (const emp of list) {
                        const shift = shiftFor(emp._id.toString());
                        let label = scope === 'group'
                            ? (orgNameById?.get(emp.organizationID?.toString()) || companyName)
                            : shift.name;
                        let ord = scope === 'group' ? 0 : (parseClockMinutes(shift.startTime) ?? 9999);
                        if (flagNotStarted && !empShiftDue(emp)) { label = `${label} (yet to start)`; ord += 100000; }
                        if (!by.has(label)) by.set(label, { label, ord, names: [] });
                        by.get(label).names.push([emp.firstname, emp.lastname].filter(Boolean).join(' ').trim());
                    }
                    return [...by.values()]
                        .sort((a, b) => a.ord - b.ord || a.label.localeCompare(b.label))
                        .map((g) => ({ shift: g.label, names: g.names.filter(Boolean) }));
                };

                // Shift roster for the header line, in the order the day runs.
                const rosterSeen = new Map();
                for (const emp of employees) {
                    const s = shiftFor(emp._id.toString());
                    if (!rosterSeen.has(s.name)) rosterSeen.set(s.name, s);
                }
                const roster = [...rosterSeen.values()]
                    .sort((a, b) => (parseClockMinutes(a.startTime) ?? 9999) - (parseClockMinutes(b.startTime) ?? 9999));

                const baseCtx = {
                    companyName,
                    date: dateLabel,
                    time: timeLabel,
                    // v1 only — v2 dropped the "Shift: X (starts Y)" line because the shift split
                    // now lives inside each bucket.
                    shiftName: roster.map(s => s.name).join(', ') || 'General',
                    shiftStart: roster.map(s => formatClock12(s.startTime)).join(', ') || '-',
                };

                const items = [];
                // One WhatsApp send per phone number. A person who is BOTH an org-wide audience
                // (HR/Admin/Owner) and a manager of someone in this batch must not be messaged —
                // or billed — twice. Org-wide wins because it carries the fuller (whole-org) list.
                const sentPhones = new Set();
                const phoneKey = (p) => String(p || "").replace(/\D/g, "").slice(-10);

                // "Name (Role)" greeting so a recipient sees at a glance that the message is for
                // them and in what capacity. HR/Admin/Owner use their audience name as the label;
                // managers carry a relationLabel (Reporting vs Matrix) from the resolver.
                const ROLE_LABELS = { HR: "HR", Admin: "Admin", Owner: "Owner" };
                const greetingFor = (name, label) => `${name || "Team"} (${label})`;

                // Org-wide audiences (HR / Admin / Owner) — everyone sees the same full lists.
                // Narrowed to specific people per role when the org chose specific recipients.
                const orgWide = await resolveOrgWideRecipients(orgID, roles, recipientsByRole);
                for (const r of orgWide) {
                    const key = phoneKey(r.to);
                    if (!key || sentPhones.has(key)) continue;
                    sentPhones.add(key);
                    items.push({
                        to: r.to,
                        employeeID: r.employeeID,
                        recipientType: r.recipientType,
                        dedupKey,
                        ctx: {
                            ...baseCtx,
                            greeting: greetingFor(r.name, ROLE_LABELS[r.recipientType] || r.recipientType),
                            present: groupsOf(buckets.present),
                            absent: groupsOf(buckets.absent, { flagNotStarted: true }),
                            weekOff: groupsOf(buckets.weekOff),
                            onLeave: groupsOf(buckets.onLeave),
                        },
                    });
                }

                // Managers — each sees ONLY their own team. Resolved outward from the employees, so
                // a manager in another company (group/cross-org) is still found and still gets only
                // their own people. Both reporting and matrix managers, tagged via relationLabel.
                const managers = await resolveManagerRecipients(employees, roles.includes(MANAGER_AUDIENCE));
                for (const m of managers) {
                    const key = phoneKey(m.to);
                    if (!key || sentPhones.has(key)) continue; // already messaged as an org-wide recipient
                    sentPhones.add(key);
                    const ofMine = (bucket) => buckets[bucket].filter(e => m.employeeIDs.has(e._id.toString()));
                    const mine = (bucket) => groupsOf(ofMine(bucket), { flagNotStarted: bucket === 'absent' });
                    items.push({
                        to: m.to,
                        employeeID: m.employeeID,
                        recipientType: m.recipientType,
                        dedupKey,
                        ctx: {
                            ...baseCtx,
                            greeting: greetingFor(m.name, m.relationLabel || "Manager"),
                            present: mine('present'),
                            absent: mine('absent'),
                            weekOff: mine('weekOff'),
                            onLeave: mine('onLeave'),
                        },
                    });
                }

                if (!items.length) continue;
                await NotificationService.sendWhatsAppBulk({ orgID, event: 'attendanceDigest', items });
            }
        }
    } catch (error) {
        console.error("[NotifCron] WhatsApp attendance digest error:", error.message);
    }
};

// ── Job: Notice schedule sweep (every 5 min) ──────────────────────────────
//
// Two jobs in one tick, because both are "the clock has passed a date on a Notice":
//   1. PUBLISH  — Scheduled notices whose publishAt has arrived.
//   2. EXPIRE   — Published notices whose expiresAt has passed.
//
// Publication goes through publishNotice() in the controller — the same function the create
// and update paths call. It is imported rather than reimplemented: Phase 1 of this build shipped
// a critical bug (the LWD sweep doing a status flip instead of the full relieve cascade) whose
// only cause was a cron reimplementing what a controller already did.
//
// Expiry only rewrites `status` so HR can filter on it. It is NOT what hides an expired notice
// from employees — the list query filters on expiresAt directly, so a tick that never runs
// cannot leave a stale notice on someone's screen.
const runNoticeScheduleJob = async () => {
    try {
        const { Notice } = await import('../models/Notice.model.js');
        const { publishNotice } = await import('../controllers/Notice.controller.js');
        const now = new Date();

        const due = await Notice.find({
            status: 'Scheduled',
            publishAt: { $ne: null, $lte: now },
            // Belt-and-braces against a notice that somehow delivered while still marked
            // Scheduled — publishNotice() would refuse it anyway, but not fetching it keeps
            // the log line honest about how many were actually published.
            publishedAt: null,
        }).limit(500);

        let published = 0, failed = 0;
        for (const notice of due) {
            try {
                const result = await publishNotice(notice);
                if (result.published) published++;
            } catch (e) {
                // One bad notice must not stop the rest of the batch.
                failed++;
                console.error(`[NotifCron] notice ${notice._id} publish failed:`, e.message);
            }
        }

        const expired = await Notice.updateMany(
            { status: 'Published', expiresAt: { $ne: null, $lte: now } },
            { $set: { status: 'Expired' } }
        );

        if (published || failed || expired.modifiedCount) {
            console.log(`[NotifCron] Notices: ${published} published, ${failed} failed, ${expired.modifiedCount} expired`);
        }
    } catch (error) {
        console.error("[NotifCron] Notice schedule sweep error:", error.message);
    }
};

// ── Register all cron jobs ─────────────────────────────────────────────────
//
// EVERY TENANT DATABASE. A cron tick carries no `X-Tenant-Code`, so a job registered
// directly would run against the default connection only — the control plane plus the
// pooled/shared tenants — and a dedicated-DB tenant would silently receive none of these
// alerts, reminders or WhatsApp sends. Nothing would error or log; a job that finds no
// data looks exactly like a job with none to find. `sweepAllTenants` (utils/tenantSweep.js)
// runs each job once per tenant database, the same way `letterScheduler.js` already does.
// The jobs themselves stay single-database functions — each can still be imported and run
// directly against one database in a test.
export const startNotificationScheduler = () => {
    // Attendance missing: Daily at 10:00 AM IST
    cron.schedule('0 10 * * *', sweepAllTenants('attendance-missing', runAttendanceMissingJob), { timezone: 'Asia/Kolkata' });

    // Probation alert: Daily at 9:00 AM IST
    cron.schedule('0 9 * * *', sweepAllTenants('probation-alert', runProbationAlertJob), { timezone: 'Asia/Kolkata' });

    // Birthday wishes: Daily at 8:00 AM IST
    cron.schedule('0 8 * * *', sweepAllTenants('birthday', runBirthdayJob), { timezone: 'Asia/Kolkata' });

    // Check-in reminder: Every 5 min (shift-aware, opt-in per org)
    cron.schedule('*/5 * * * *', sweepAllTenants('checkin-reminder', runCheckinReminderJob), { timezone: 'Asia/Kolkata' });

    // Check-out reminder: Every 5 min (shift-aware, opt-in per org)
    cron.schedule('*/5 * * * *', sweepAllTenants('checkout-reminder', runCheckoutReminderJob), { timezone: 'Asia/Kolkata' });

    // Pending approval escalation: Daily 11 AM IST
    cron.schedule('0 11 * * *', sweepAllTenants('approval-escalation', runPendingApprovalEscalationJob), { timezone: 'Asia/Kolkata' });

    // Workflow SLA escalation (widens authorizedReviewerIDs on a stale stage): Daily 11 AM IST
    cron.schedule('0 11 * * *', sweepAllTenants('workflow-escalation', runWorkflowEscalationSweepJob), { timezone: 'Asia/Kolkata' });

    // Regularization reminder (absent / missing-punch days with no request raised):
    // every 5 min; each org picks its own days-of-month + clock time, so the tick only
    // fires inside that org's window.
    cron.schedule('*/5 * * * *', sweepAllTenants('regularization-reminder', runRegularizationReminderJob), { timezone: 'Asia/Kolkata' });

    // Holiday-tomorrow reminder: Daily 6 PM IST
    cron.schedule('0 18 * * *', sweepAllTenants('holiday-tomorrow', runHolidayTomorrowJob), { timezone: 'Asia/Kolkata' });

    // Travel-claim auto-generation: 1st of month, 3 AM IST (for the just-finished month)
    cron.schedule('0 3 1 * *', sweepAllTenants('travel-claim-autogen', runTravelClaimAutoGenJob), { timezone: 'Asia/Kolkata' });

    // Idle/stationary tracking alert: every 15 min, working-hours gated
    cron.schedule('*/15 * * * *', sweepAllTenants('idle-tracking-alert', runIdleTrackingAlertJob), { timezone: 'Asia/Kolkata' });

    // Missed client-visit sweep: Daily 8 PM IST
    cron.schedule('0 20 * * *', sweepAllTenants('missed-visit', runMissedVisitCheckJob), { timezone: 'Asia/Kolkata' });

    // WhatsApp attendance digest: every 5 min (per-shift, opt-in per org)
    cron.schedule('*/5 * * * *', sweepAllTenants('wa-attendance-digest', runAttendanceDigestJob), { timezone: 'Asia/Kolkata' });

    // Deputation sweep: Daily 7 AM IST (docs/DEPUTATION.md §6/§12.4 — stuck-acceptance
    // alerts, auto-repatriation on endDate, 30/15/7-day expiry reminders)
    cron.schedule('0 7 * * *', sweepAllTenants('deputation-sweep', runDeputationSweepJob), { timezone: 'Asia/Kolkata' });

    // Appraisal deadline reminders: Daily at 9:00 AM IST
    cron.schedule('0 9 * * *', sweepAllTenants('appraisal-deadline-reminder', runAppraisalDeadlineReminderJob), { timezone: 'Asia/Kolkata' });

    // Notice schedule sweep: every 5 min — publishes scheduled notices, expires past ones.
    // 5 minutes rather than hourly because a notice scheduled for "9:00 AM Monday" that
    // lands at 10:00 is a visibly broken promise to whoever scheduled it.
    cron.schedule('*/5 * * * *', sweepAllTenants('notice-schedule', runNoticeScheduleJob), { timezone: 'Asia/Kolkata' });

    console.log("[NotifCron] Notification scheduler started (attendance 10AM, probation 9AM, birthday 8AM, check-in/out every 5min, escalation 11AM, workflow-SLA-escalation 11AM, holiday-tom 6PM, travel-claim 1st@3AM, idle-alert every 15min, missed-visit 8PM, WA digest every 5min, deputation sweep 7AM, notice schedule every 5min IST — all tenant databases)");
};
