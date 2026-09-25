import { Arrear } from "../models/Arrear.model.js";
import { Employee } from "../models/Employee.model.js";
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js";
import { logAction } from "../utils/logger.js";
import { fillDeputedHostFields } from "../utils/deputationVisibility.js";

// Month name helper
const MONTH_NAMES = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// GET /api/v1/arrears — list arrears with filters
export const HandleGetArrears = async (req, res) => {
    try {
        const { employeeID, status, forMonth, forYear, page = 1, limit = 50 } = req.query;

        const query = {};

        // Org access check
        if (req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            query.organizationID = { $in: [...(await resolveScopedOrgIds(req))] };
        }

        if (employeeID) query.employee = employeeID;
        if (status) query.status = status;
        if (forMonth) query.forMonth = Number(forMonth);
        if (forYear) query.forYear = Number(forYear);

        const skip = (Number(page) - 1) * Number(limit);

        const [arrears, total] = await Promise.all([
            Arrear.find(query)
                .populate({
                    path: 'employee',
                    select: 'firstname lastname empCode email department designation',
                    populate: [
                        { path: 'department', select: 'name' },
                        { path: 'designation', select: 'name' }
                    ]
                })
                .populate('referenceCalcID', 'finalPayableSalary month year')
                .populate('includedInCalcID', 'finalPayableSalary month year')
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(Number(limit))
                .lean(),
            Arrear.countDocuments(query)
        ]);
        await fillDeputedHostFields(arrears.map(a => a.employee).filter(Boolean));

        // Count pending arrears for badge
        const pendingCount = await Arrear.countDocuments({
            ...query,
            status: 'PENDING'
        });

        return res.status(200).json({
            success: true,
            data: arrears,
            total,
            pendingCount,
            page: Number(page),
            totalPages: Math.ceil(total / Number(limit))
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// GET /api/v1/arrears/pending-count — lightweight badge count
export const HandleGetPendingArrearCount = async (req, res) => {
    try {
        const query = { status: 'PENDING' };

        if (req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            query.organizationID = { $in: [...(await resolveScopedOrgIds(req))] };
        }

        const count = await Arrear.countDocuments(query);
        return res.status(200).json({ success: true, count });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// POST /api/v1/arrears/manual — create a manual arrear entry
export const HandleCreateManualArrear = async (req, res) => {
    try {
        const { employeeID, forMonth, forYear, arrearAmount, reason } = req.body;

        if (!employeeID || !forMonth || !forYear || arrearAmount === undefined || arrearAmount === null) {
            return res.status(400).json({
                success: false,
                message: "employeeID, forMonth, forYear, and arrearAmount are required"
            });
        }

        if (forMonth < 1 || forMonth > 12) {
            return res.status(400).json({ success: false, message: "forMonth must be between 1 and 12" });
        }

        // Verify employee exists and get org
        const employee = await Employee.findById(employeeID).select('organizationID firstname lastname');
        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" });
        }

        // Org access check
        if (req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedIds = [...(await resolveScopedOrgIds(req))];
            if (!allowedIds.includes(employee.organizationID.toString())) {
                return res.status(403).json({ success: false, message: "Not authorized for this employee's organization" });
            }
        }

        // Find the reference salary calc for the target month (if exists)
        const refCalc = await SalaryCalculation.findOne({
            employee: employeeID,
            month: Number(forMonth),
            year: Number(forYear)
        }).select('_id finalPayableSalary');

        const arrear = await Arrear.create({
            employee: employeeID,
            organizationID: employee.organizationID,
            forMonth: Number(forMonth),
            forYear: Number(forYear),
            referenceCalcID: refCalc?._id || null,
            originalNetPay: refCalc?.finalPayableSalary || 0,
            revisedNetPay: (refCalc?.finalPayableSalary || 0) + Number(arrearAmount),
            arrearAmount: Number(arrearAmount),
            reasonType: 'MANUAL',
            reason: reason || '',
            status: 'PENDING',
            createdBy: req.AdminId || req.HRid || req.EMid || req.userId,
            createdByModel: req.AdminId ? 'Admin' : req.HRid ? 'HumanResources' : 'Employee'
        });

        logAction(req, "CREATE", "Arrear", arrear._id, "Arrear", null, arrear.toObject(),
            `Manual arrear created for ${employee.firstname} ${employee.lastname} — ${MONTH_NAMES[forMonth]} ${forYear}: ${arrearAmount >= 0 ? '+' : ''}${arrearAmount}`);

        return res.status(201).json({
            success: true,
            message: "Manual arrear created successfully",
            data: arrear
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// POST /api/v1/arrears/bulk — batch-create manual arrears for multiple employees
// Body: { entries: [{ employeeID, forMonth, forYear, arrearAmount, reason }, ...] }
// Per-row forMonth/forYear/reason override the optional shared defaults on each entry.
// Returns { created, failed } — failures never block other rows.
export const HandleBulkCreateArrears = async (req, res) => {
    try {
        const { entries } = req.body;
        if (!Array.isArray(entries) || entries.length === 0) {
            return res.status(400).json({ success: false, message: "entries array is required" });
        }
        if (entries.length > 2000) {
            return res.status(400).json({ success: false, message: "Max 2000 entries per bulk call" });
        }

        // Org access scope
        let allowedOrgIds = null;
        if (req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            allowedOrgIds = await resolveScopedOrgIds(req);
        }

        // Pre-fetch all referenced employees in one query
        const empIds = [...new Set(entries.map(e => e.employeeID).filter(Boolean))];
        const employees = await Employee.find({ _id: { $in: empIds } })
            .select('organizationID firstname lastname')
            .lean();
        const empMap = new Map(employees.map(e => [e._id.toString(), e]));

        const created = [];
        const failed = [];

        for (let i = 0; i < entries.length; i++) {
            const { employeeID, forMonth, forYear, arrearAmount, reason } = entries[i] || {};
            const rowLabel = `Row ${i + 1}`;

            if (!employeeID || !forMonth || !forYear || arrearAmount === undefined || arrearAmount === null || arrearAmount === "") {
                failed.push({ row: i, employeeID, message: "Missing required fields" });
                continue;
            }
            const month = Number(forMonth), year = Number(forYear), amount = Number(arrearAmount);
            if (month < 1 || month > 12) {
                failed.push({ row: i, employeeID, message: "forMonth must be 1–12" });
                continue;
            }
            if (!Number.isFinite(amount) || amount === 0) {
                failed.push({ row: i, employeeID, message: "arrearAmount must be a non-zero number" });
                continue;
            }

            const emp = empMap.get(employeeID.toString());
            if (!emp) {
                failed.push({ row: i, employeeID, message: "Employee not found" });
                continue;
            }
            if (allowedOrgIds && !allowedOrgIds.has(emp.organizationID.toString())) {
                failed.push({ row: i, employeeID, message: "Not authorized for this employee's organization" });
                continue;
            }

            try {
                const refCalc = await SalaryCalculation.findOne({ employee: employeeID, month, year })
                    .select('_id finalPayableSalary').lean();

                const doc = await Arrear.create({
                    employee: employeeID,
                    organizationID: emp.organizationID,
                    forMonth: month,
                    forYear: year,
                    referenceCalcID: refCalc?._id || null,
                    originalNetPay: refCalc?.finalPayableSalary || 0,
                    revisedNetPay: (refCalc?.finalPayableSalary || 0) + amount,
                    arrearAmount: amount,
                    reasonType: 'MANUAL',
                    reason: reason || '',
                    status: 'PENDING',
                    createdBy: req.AdminId || req.HRid || req.EMid || req.userId,
                    createdByModel: req.AdminId ? 'Admin' : req.HRid ? 'HumanResources' : 'Employee'
                });
                created.push(doc);
            } catch (err) {
                failed.push({ row: i, employeeID, message: err.message });
            }
        }

        logAction(req, "CREATE", "Arrear", null, "Arrear", null, { createdCount: created.length, failedCount: failed.length },
            `Bulk arrears: ${created.length} created, ${failed.length} failed`);

        return res.status(200).json({
            success: true,
            message: `${created.length} arrear(s) created, ${failed.length} failed`,
            createdCount: created.length,
            failedCount: failed.length,
            data: created,
            failed
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// DELETE /api/v1/arrears/:id — dismiss (soft-delete) an arrear
export const HandleDismissArrear = async (req, res) => {
    try {
        const { id } = req.params;

        const arrear = await Arrear.findById(id);
        if (!arrear) {
            return res.status(404).json({ success: false, message: "Arrear not found" });
        }

        if (arrear.status === 'INCLUDED') {
            return res.status(400).json({
                success: false,
                message: "Cannot dismiss an arrear that has already been included in payroll"
            });
        }

        // Org access check
        if (req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedIds = [...(await resolveScopedOrgIds(req))];
            if (!allowedIds.includes(arrear.organizationID.toString())) {
                return res.status(403).json({ success: false, message: "Not authorized" });
            }
        }

        const oldData = arrear.toObject();
        arrear.status = 'DISMISSED';
        await arrear.save();

        logAction(req, "DELETE", "Arrear", arrear._id, "Arrear", oldData, arrear.toObject(),
            `Arrear dismissed for ${MONTH_NAMES[arrear.forMonth]} ${arrear.forYear}`);

        return res.status(200).json({
            success: true,
            message: "Arrear dismissed successfully",
            data: arrear
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};
