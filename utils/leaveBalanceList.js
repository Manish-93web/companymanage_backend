import { Employee } from "../models/Employee.model.js"
import { LeaveType } from "../models/LeaveType.model.js"
import { getOnLeaveStatusesForEmployee } from "./leaveStatus.js"
import { calculateLeaveDays } from "./leaveCalculations.js"
import { getEffectiveGrant } from "./leaveProRata.js"
import { fetchAncestorOrganizationIds } from "./hierarchy.js"

/**
 * Reusable per-leave-type balance computation for a single employee.
 *
 * Extracted verbatim from HandleGetEmployeeLeaveBalance so both the HTTP
 * handler and document resolvers (e.g. VariableResolver's leave_balance[])
 * share ONE source of truth. Pure compute — NO side-effects: the caller runs
 * the balanceSyncOps write-through (kept out of here on purpose).
 *
 * @param {Object}   args
 * @param {string}   args.employeeId   Already-resolved employee _id (no "me"/req logic).
 * @param {string}   args.callerOrgId  Caller's org id used for ancestor scoping of
 *                                     visible leave types (replaces handler's req.ORGID).
 * @returns {Promise<{ result: Array, balanceSyncOps: Array }>}
 *   `result` — per-leave-type list (same object shapes as the handler emits).
 *   `balanceSyncOps` — Employee.bulkWrite ops the caller should fire-and-forget.
 *   Returns `{ result: [], balanceSyncOps: [] }` when the employee is missing
 *   or not Active (mirrors the handler's `status !== 'Active'` guard, but empty
 *   rather than throwing).
 */
export const getEmployeeLeaveBalanceList = async ({ employeeId, callerOrgId }) => {
    if (!employeeId) {
        return { result: [], balanceSyncOps: [] };
    }

    const employee = await Employee.findById(employeeId).lean();
    if (!employee || employee.status !== 'Active') {
        return { result: [], balanceSyncOps: [] };
    }

    // Per-org leave-year window — must respect the EMPLOYEE's org's
    // leaveYearStart (not the caller's) so HR-at-parent viewing a child-org
    // employee gets the same "taken" count the employee sees themselves.
    // Mirrors HR/Admin's HandleGetAllEmployeesLeaveBalances behavior so
    // both pages agree on the current leave-year boundary.
    const { getLeaveYearWindow } = await import("./fiscalYear.js");
    const { Organization } = await import("../models/Organization.model.js");
    const empOrgDoc = employee.organizationID
        ? await Organization.findById(employee.organizationID).select("leaveYearStart").lean()
        : null;
    const leaveYearWindow = getLeaveYearWindow(empOrgDoc?.leaveYearStart, new Date());

    const ancestorOrgIDs = await fetchAncestorOrganizationIds(callerOrgId);
    const allowedOrgIDs = [callerOrgId, ...ancestorOrgIDs];

    const allLeaveTypes = await LeaveType.find({
        $or: [
            { organizationID: { $in: allowedOrgIDs } },
            { isSystemDefault: true }
        ]
    }).lean();

    const orgSpecificNames = new Set(
        allLeaveTypes
            .filter(lt => !lt.isSystemDefault)
            .map(lt => (lt.name || "").toLowerCase())
    );

    let leaveTypes = allLeaveTypes.filter(lt => {
        if (lt.isSystemDefault && orgSpecificNames.has((lt.name || "").toLowerCase())) return false;
        return lt.isActive !== false;
    });

    // F2 plan-membership gate: if employee has a plan, only its leave types remain.
    // Pre-build override map so balance calc can apply per-plan overrides per leave type.
    const planOverrideMap = new Map()
    if (employee.leavePlanID) {
        const { LeavePlan } = await import("../models/LeavePlan.model.js")
        const plan = await LeavePlan.findById(employee.leavePlanID).lean()
        if (plan && plan.isActive) {
            const planLeaveTypeIDs = new Set((plan.leaveTypes || []).map(e => e.leaveTypeID?.toString()).filter(Boolean))
            leaveTypes = leaveTypes.filter(lt => planLeaveTypeIDs.has(lt._id?.toString()))
            for (const e of (plan.leaveTypes || [])) {
                if (e.leaveTypeID) planOverrideMap.set(e.leaveTypeID.toString(), e)
            }
        }
    }

    // F3 — pre-aggregate manual adjustments for this employee × visible leave types in one query
    const { sumAdjustmentsBulk, getAdjustmentsForPair } = await import("./leaveAdjustmentEngine.js")
    const adjustmentsMap = await sumAdjustmentsBulk(
        [employeeId],
        leaveTypes.map(lt => lt._id),
        new Date()
    )

    // "Taken" statuses follow the EMPLOYEE (leaveApprovalMode of their `leavePolicyOrgID`), not
    // the caller's org — so an HR at a parent/group company sees the same count the employee
    // sees, and a deputed employee is counted under the policy that actually governs them.
    const onLeaveStatuses = await getOnLeaveStatusesForEmployee(employee);

    const employeeWithLeaves = await Employee.findById(employeeId)
        .populate({
            path: "leaverequest",
            select: "leaveType startdate enddate status isHalfDay lopDays",
            match: {
                status: { $in: onLeaveStatuses },
                startdate: { $gte: leaveYearWindow.start, $lte: leaveYearWindow.end }
            }
        }).lean();

    const result = await Promise.all(leaveTypes.map(async (lt) => {
        // Comp-off leave types show the employee's compOffBalance
        if (lt.isCompOff) {
            return {
                _id: lt._id,
                name: lt.name,
                maxDays: null,
                isHalfDay: lt.isHalfDay,
                isCompOff: true,
                // Comp-off has no opening/availed ledger — expose current balance as
                // opening and 0 availed so the payslip leave-balance table stays uniform.
                openingBalance: employee.compOffBalance || 0,
                availed: 0,
                remaining: employee.compOffBalance || 0,
                exhausted: (employee.compOffBalance || 0) <= 0
            };
        }

        const balanceEntry = employee.leaveBalance?.find(
            b => b.leaveType.toString() === lt._id.toString()
        );

        const approvedLeaves = (employeeWithLeaves.leaverequest || []).filter(leave => {
            const leaveTypeId = leave.leaveType?._id?.toString() || leave.leaveType?.toString()
            return leaveTypeId === lt._id.toString() && onLeaveStatuses.includes(leave.status)
        });

        // LOP-flagged days were never deducted from balance and don't count as paid "taken" —
        // tracked separately (lopDaysThisPeriod) so remaining balance stays an honest 0-floor
        // instead of showing a confusing negative number.
        let takenFromRequests = 0;
        let lopDaysThisPeriod = 0;
        approvedLeaves.forEach(leave => {
            const days = calculateLeaveDays(leave.startdate, leave.enddate, leave.isHalfDay);
            const lop = leave.lopDays || 0;
            takenFromRequests += Math.max(0, days - lop);
            lopDaysThisPeriod += Math.min(lop, days);
        });

        const baseTaken = balanceEntry ? (balanceEntry.taken || 0) : 0;
        const openingBalance = balanceEntry ? (balanceEntry.openingBalance || 0) : 0;
        const encashedDays = balanceEntry ? (balanceEntry.encashedDays || 0) : 0;
        const totalTaken = baseTaken + takenFromRequests;
        // Apply plan override for maxDays if set (per-cohort cap), else use leaveType.maxDays
        const planOverride = planOverrideMap.get(lt._id?.toString()) || null
        const ltForCalc = planOverride && planOverride.maxDaysOverride != null
            ? { ...lt, maxDays: planOverride.maxDaysOverride }
            : lt
        const allocated = getEffectiveGrant(ltForCalc, balanceEntry, employee, { planOverride });
        // F3 — manual HR adjustments contribute to balance (signed sum)
        const adjustmentDays = getAdjustmentsForPair(adjustmentsMap, employeeId, lt._id);

        // Unpaid (LWP) leave types have no quota/balance concept — never "exhausted",
        // and there's no capped "remaining"/"allocated" figure to report. Surface null
        // (this codebase's convention for "uncapped") instead of the raw Infinity that
        // getEffectiveGrant returns for these, so API consumers never need to special-case it.
        const isUnpaidType = lt.isPaid === false;

        // Remaining balance always floors at 0 — a shortfall beyond that is priced as LOP
        // (negativeBalancePolicy) and surfaced separately via lopDaysThisPeriod below, not as
        // a negative balance.
        const remaining = isUnpaidType
            ? null
            : Math.max(0, openingBalance + allocated + adjustmentDays - totalTaken - encashedDays);

        return {
            _id: lt._id,
            name: lt.name,
            maxDays: ltForCalc.maxDays,
            isPaid: lt.isPaid,
            isHalfDay: lt.isHalfDay,
            isCompOff: false,
            allocationMode: lt.allocationMode || "lump-sum",
            allocatedDays: isUnpaidType ? null : allocated,
            adjustmentDays,
            // Emitted for payslip leave-balance table (opening / availed / closing).
            // openingBalance = carry-in; availed = base taken + approved-request days;
            // remaining (below) = closing balance.
            openingBalance,
            availed: totalTaken,
            remaining,
            lopDaysThisPeriod,
            exhausted: isUnpaidType ? false : (remaining <= 0 && allocated > 0),
            planOverrideApplied: !!planOverride
        };
    }));

    // Write computed balances back to leaveBalance.balance (write-through cache).
    // Built here but NOT executed — the caller runs Employee.bulkWrite as
    // fire-and-forget so this util stays a pure computation.
    const balanceSyncOps = result
        .filter(r => !r.isCompOff && r.isPaid !== false)
        .map(r => ({
            updateOne: {
                filter: { _id: employeeId, 'leaveBalance.leaveType': r._id },
                update: { $set: { 'leaveBalance.$.balance': r.remaining } }
            }
        }));

    return { result, balanceSyncOps };
};
