import { Employee } from "../models/Employee.model.js";
import { resolveScopedOrgIds, guardOrgScope } from "../utils/orgScopeGuard.js";
import { LeaveType } from "../models/LeaveType.model.js";
import { LeaveEncashment } from "../models/LeaveEncashment.model.js";
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { logAction } from "../utils/logger.js";
import { getEffectiveGrant } from "../utils/leaveProRata.js";
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds } from "../utils/hierarchy.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Fetch perDaySalary from the latest SalaryCalculation — uses the same value
// the salary engine computed for that month (accounts for actual calendar days, LWP, etc.)
const computePerDaySalary = async (employeeId, orgId) => {
    const latest = await SalaryCalculation.findOne({ employee: employeeId, organizationID: orgId })
        .sort({ year: -1, month: -1 })
        .select("perDaySalary")
        .lean();
    return latest?.perDaySalary || 0;
};

// Verify the leaveType is accessible to the employee's org (own, ancestor, or system-default)
const isLeaveTypeAccessible = async (leaveType, employeeOrgId) => {
    if (leaveType.isSystemDefault) return true;
    const ltOrgId = leaveType.organizationID?.toString();
    if (!ltOrgId) return false;
    if (ltOrgId === employeeOrgId) return true;
    const ancestors = await fetchAncestorOrganizationIds(employeeOrgId);
    return ancestors.map(id => id.toString()).includes(ltOrgId);
};

// ---------------------------------------------------------------------------
// POST /api/v1/leave/encashment
// HR/Admin triggers manual or year-end encashment for an employee
// ---------------------------------------------------------------------------
export const HandleCreateEncashment = async (req, res) => {
    try {
        const { employeeId, leaveTypeId, daysToEncash, perDaySalary: overridePerDay, reason = "Manual", notes = "" } = req.body;

        if (!employeeId || !leaveTypeId || !daysToEncash) {
            return res.status(400).json({ success: false, message: "employeeId, leaveTypeId and daysToEncash are required" });
        }

        if (daysToEncash <= 0) {
            return res.status(400).json({ success: false, message: "daysToEncash must be greater than 0" });
        }

        const employee = await Employee.findById(employeeId).lean();
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });
        if (!(await guardOrgScope(req, res, employee.organizationID))) return;

        const leaveType = await LeaveType.findById(leaveTypeId).lean();
        if (!leaveType) return res.status(404).json({ success: false, message: "Leave type not found" });
        if (!leaveType.encashmentEnabled) {
            return res.status(400).json({ success: false, message: `Encashment is not enabled for '${leaveType.name}'` });
        }

        // Verify this leave type is accessible to the employee's org
        const empOrgId = employee.organizationID?.toString();
        const accessible = await isLeaveTypeAccessible(leaveType, empOrgId);
        if (!accessible) {
            return res.status(403).json({ success: false, message: "This leave type does not belong to the employee's organization" });
        }

        const balanceEntry = employee.leaveBalance?.find(b => b.leaveType.toString() === leaveTypeId);
        const encashedSoFar = balanceEntry?.encashedDays || 0;
        const effectiveGrant = getEffectiveGrant(leaveType, balanceEntry, employee);
        const openingBalance = balanceEntry?.openingBalance || 0;
        const manualTaken = balanceEntry?.taken || 0;
        const availableBalance = Math.max(0, openingBalance + effectiveGrant - manualTaken - encashedSoFar);

        // Enforce maxEncashableDays cap (0 = unlimited)
        if (leaveType.maxEncashableDays > 0) {
            const remainingEncashable = leaveType.maxEncashableDays - encashedSoFar;
            if (daysToEncash > remainingEncashable) {
                return res.status(400).json({
                    success: false,
                    message: `Cannot encash ${daysToEncash} days. Max encashable: ${leaveType.maxEncashableDays}, already encashed: ${encashedSoFar}`
                });
            }
        }

        if (daysToEncash > availableBalance) {
            return res.status(400).json({
                success: false,
                message: `Insufficient balance. Available: ${availableBalance} days, requested: ${daysToEncash} days`
            });
        }

        const orgId = employee.organizationID?.toString();
        const perDaySalary = overridePerDay > 0 ? overridePerDay : await computePerDaySalary(employeeId, orgId);
        const totalAmount = parseFloat((perDaySalary * daysToEncash).toFixed(2));

        // Deduct from employee's leaveBalance.encashedDays
        await Employee.updateOne(
            { _id: employeeId, "leaveBalance.leaveType": leaveTypeId },
            { $inc: { "leaveBalance.$.encashedDays": daysToEncash } }
        );

        const encashment = await LeaveEncashment.create({
            employee: employeeId,
            leaveType: leaveTypeId,
            daysEncashed: daysToEncash,
            perDaySalary,
            totalAmount,
            encashedBy: req.userId || req.HRid || req.AdminId,
            encashedByType: req.Role === "Admin" ? "Admin" : "HumanResources",
            reason,
            notes,
            organizationID: orgId
        });

        logAction(req, "CREATE", "LeaveEncashment", encashment._id, "LeaveEncashment",
            { encashedDays: encashedSoFar },
            { encashedDays: encashedSoFar + daysToEncash, totalAmount },
            `Encashed ${daysToEncash} days of '${leaveType.name}' for employee ${employee.empCode || employeeId}`
        );

        return res.status(201).json({
            success: true,
            message: `Successfully encashed ${daysToEncash} days of ${leaveType.name}`,
            data: encashment
        });

    } catch (error) {
        console.error("[LeaveEncashment] HandleCreateEncashment error:", error);
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
};

// ---------------------------------------------------------------------------
// GET /api/v1/leave/encashment?employeeId=&leaveTypeId=&page=&limit=
// HR/Admin: list all encashments with filters
// ---------------------------------------------------------------------------
export const HandleGetEncashments = async (req, res) => {
    try {
        const { employeeId, leaveTypeId, page = 1, limit = 20 } = req.query;
        const orgId = req.ORGID;

        const allOrgIDs = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md

        const filter = { organizationID: { $in: allOrgIDs } };
        if (employeeId) filter.employee = employeeId;
        if (leaveTypeId) filter.leaveType = leaveTypeId;

        const skip = (parseInt(page) - 1) * parseInt(limit);
        const [records, total] = await Promise.all([
            LeaveEncashment.find(filter)
                .populate("employee", "empCode firstname lastname organizationID")
                .populate("leaveType", "name color")
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(parseInt(limit))
                .lean(),
            LeaveEncashment.countDocuments(filter)
        ]);

        return res.status(200).json({
            success: true,
            data: records,
            pagination: { total, page: parseInt(page), limit: parseInt(limit), pages: Math.ceil(total / parseInt(limit)) }
        });

    } catch (error) {
        console.error("[LeaveEncashment] HandleGetEncashments error:", error);
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
};

// ---------------------------------------------------------------------------
// GET /api/v1/leave/encashment/my
// Employee: own encashment history
// ---------------------------------------------------------------------------
export const HandleGetEmployeeEncashments = async (req, res) => {
    try {
        const employeeId = req.EMid || req.userId;
        if (!employeeId) return res.status(400).json({ success: false, message: "Not authenticated as employee" });

        const records = await LeaveEncashment.find({ employee: employeeId })
            .populate("leaveType", "name color")
            .sort({ createdAt: -1 })
            .lean();

        return res.status(200).json({ success: true, data: records });

    } catch (error) {
        console.error("[LeaveEncashment] HandleGetEmployeeEncashments error:", error);
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
};

// ---------------------------------------------------------------------------
// GET /api/v1/leave/encashment/eligible/:employeeId
// HR/Admin: check which leave types are encashable and how many days
// ---------------------------------------------------------------------------
export const HandleGetEncashmentEligibility = async (req, res) => {
    try {
        const { employeeId } = req.params;
        if (!employeeId) return res.status(400).json({ success: false, message: "Employee ID required" });

        const employee = await Employee.findById(employeeId).lean();
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });
        if (!(await guardOrgScope(req, res, employee.organizationID))) return;

        const ancestorOrgIDs = await fetchAncestorOrganizationIds(req.ORGID);
        const leaveTypes = await LeaveType.find({
            $or: [
                { organizationID: { $in: [req.ORGID, ...ancestorOrgIDs] } },
                { isSystemDefault: true }
            ],
            encashmentEnabled: true,
            isActive: true
        }).lean();

        const orgId = employee.organizationID?.toString();
        const perDaySalary = await computePerDaySalary(employeeId, orgId);

        const eligible = leaveTypes.map(lt => {
            const balanceEntry = employee.leaveBalance?.find(b => b.leaveType.toString() === lt._id.toString());
            const encashedSoFar = balanceEntry?.encashedDays || 0;
            const effectiveGrant = getEffectiveGrant(lt, balanceEntry, employee);
            const openingBalance = balanceEntry?.openingBalance || 0;
            const manualTaken = balanceEntry?.taken || 0;
            const availableBalance = Math.max(0, openingBalance + effectiveGrant - manualTaken - encashedSoFar);

            const maxEncashable = lt.maxEncashableDays > 0
                ? Math.max(0, lt.maxEncashableDays - encashedSoFar)
                : availableBalance;

            const encashableDays = Math.min(availableBalance, maxEncashable);

            return {
                leaveType: { _id: lt._id, name: lt.name, color: lt.color },
                availableBalance,
                encashedSoFar,
                maxEncashableDays: lt.maxEncashableDays,
                encashableDays,
                estimatedAmount: parseFloat((encashableDays * perDaySalary).toFixed(2)),
                perDaySalary
            };
        }).filter(e => e.encashableDays > 0);

        return res.status(200).json({ success: true, data: eligible, perDaySalary });

    } catch (error) {
        console.error("[LeaveEncashment] HandleGetEncashmentEligibility error:", error);
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
};
