import { ShiftSwapGroup } from '../models/ShiftSwapGroup.model.js';
import { EmployeeShift } from '../models/EmployeeShift.model.js';
import { Employee } from '../models/Employee.model.js';
import { Shift } from '../models/Shift.model.js';
import { resolveScopedOrgIds } from '../utils/orgScopeGuard.js';
import { logAction } from '../utils/logger.js';

// ─────────────────────────────────────────────────────────────────────────────
// Helper: find employees currently assigned to a shift on a given date
// ─────────────────────────────────────────────────────────────────────────────
const getEmployeesOnShiftAt = async (shiftID, date) => {
    const d = new Date(date);
    return await EmployeeShift.find({
        shiftID,
        isActive: true,
        effectiveFrom: { $lte: d },
        $or: [{ effectiveTo: null }, { effectiveTo: { $gte: d } }],
    }).select('employeeID organizationID assignmentType notes priority');
};

// ─────────────────────────────────────────────────────────────────────────────
// Helper: reassign one employee from one shift to another, effective on a date
// ─────────────────────────────────────────────────────────────────────────────
const reassignEmployee = async ({ employeeID, organizationID, newShiftID, effectiveDate, assignedBy, assignedByType }) => {
    const d = new Date(effectiveDate);
    d.setUTCHours(0, 0, 0, 0);

    // End current active assignment one day before effective date
    const dayBefore = new Date(d);
    dayBefore.setUTCDate(dayBefore.getUTCDate() - 1);

    await EmployeeShift.updateMany(
        {
            employeeID,
            isActive: true,
            effectiveFrom: { $lte: d },
            $or: [{ effectiveTo: null }, { effectiveTo: { $gte: d } }],
        },
        { $set: { effectiveTo: dayBefore } }
    );

    // Create new assignment starting from effectiveDate
    await EmployeeShift.create({
        employeeID,
        organizationID,
        shiftID: newShiftID,
        assignmentType: 'Permanent',
        effectiveFrom: d,
        effectiveTo: null,
        isActive: true,
        assignedBy,
        assignedByType,
        notes: 'Assigned via Shift Group Swap',
    });

    // Update Employee.currentShiftID
    await Employee.findByIdAndUpdate(employeeID, { $set: { currentShiftID: newShiftID } });
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /preview — preview which employees are in each shift on a date
// ─────────────────────────────────────────────────────────────────────────────
export const HandlePreviewShiftGroupSwap = async (req, res) => {
    try {
        const { shiftAId, shiftBId, date } = req.query;

        if (!shiftAId || !shiftBId || !date) {
            return res.status(400).json({ success: false, message: 'shiftAId, shiftBId and date are required' });
        }
        if (shiftAId === shiftBId) {
            return res.status(400).json({ success: false, message: 'Cannot swap a shift with itself' });
        }

        const parsedDate = new Date(date);
        if (isNaN(parsedDate)) return res.status(400).json({ success: false, message: 'Invalid date' });

        const [shiftA, shiftB] = await Promise.all([
            Shift.findById(shiftAId).select('shiftName shiftCode startTime endTime color'),
            Shift.findById(shiftBId).select('shiftName shiftCode startTime endTime color'),
        ]);
        if (!shiftA || !shiftB) return res.status(404).json({ success: false, message: 'One or both shifts not found' });

        const [assignmentsA, assignmentsB] = await Promise.all([
            getEmployeesOnShiftAt(shiftAId, parsedDate),
            getEmployeesOnShiftAt(shiftBId, parsedDate),
        ]);

        const empIdsA = assignmentsA.map(a => a.employeeID);
        const empIdsB = assignmentsB.map(a => a.employeeID);

        const [employeesA, employeesB] = await Promise.all([
            Employee.find({ _id: { $in: empIdsA } }).select('firstname lastname empCode'),
            Employee.find({ _id: { $in: empIdsB } }).select('firstname lastname empCode'),
        ]);

        return res.status(200).json({
            success: true,
            data: {
                shiftA: { ...shiftA.toObject(), employees: employeesA },
                shiftB: { ...shiftB.toObject(), employees: employeesB },
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST / — create and immediately apply a shift group swap
// ─────────────────────────────────────────────────────────────────────────────
export const HandleCreateShiftGroupSwap = async (req, res) => {
    try {
        const { shiftAId, shiftBId, effectiveDate, reason } = req.body;

        if (!shiftAId || !shiftBId || !effectiveDate) {
            return res.status(400).json({ success: false, message: 'shiftAId, shiftBId and effectiveDate are required' });
        }
        if (shiftAId.toString() === shiftBId.toString()) {
            return res.status(400).json({ success: false, message: 'Cannot swap a shift with itself' });
        }

        const parsedDate = new Date(effectiveDate);
        if (isNaN(parsedDate)) return res.status(400).json({ success: false, message: 'Invalid effective date' });

        const [shiftA, shiftB] = await Promise.all([
            Shift.findById(shiftAId).select('shiftName shiftCode organizationID'),
            Shift.findById(shiftBId).select('shiftName shiftCode organizationID'),
        ]);
        if (!shiftA) return res.status(404).json({ success: false, message: 'Shift A not found' });
        if (!shiftB) return res.status(404).json({ success: false, message: 'Shift B not found' });

        // Org hierarchy check (non-admin) — both shifts' orgs must be in scope. Only
        // shiftA used to be checked; a caller could pull an unrelated org's shift (and
        // its employees) into the swap via shiftBId.
        const orgID = shiftA.organizationID;
        if (req.Role !== 'Admin' && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowed = [...(await resolveScopedOrgIds(req))];
            if (!allowed.includes(orgID.toString())) {
                return res.status(403).json({ success: false, message: 'You do not have permission to swap shifts in this organization' });
            }
            if (!allowed.includes(shiftB.organizationID.toString())) {
                return res.status(403).json({ success: false, message: 'You do not have permission to swap shifts in this organization' });
            }
        }

        // Get employees currently assigned to each shift
        const [assignmentsA, assignmentsB] = await Promise.all([
            getEmployeesOnShiftAt(shiftAId, parsedDate),
            getEmployeesOnShiftAt(shiftBId, parsedDate),
        ]);

        if (assignmentsA.length === 0 && assignmentsB.length === 0) {
            return res.status(400).json({ success: false, message: 'Both shifts have no employees assigned on this date. Nothing to swap.' });
        }

        const empIdsA = assignmentsA.map(a => a.employeeID);
        const empIdsB = assignmentsB.map(a => a.employeeID);

        const createdBy = req.HRid || req.AdminId || req.userId;
        const createdByType = req.userType; // "Admin", "HumanResources", or "Employee" (Managers are Employees)

        // Reassign all employees: A → B
        await Promise.all(
            assignmentsA.map(a =>
                reassignEmployee({
                    employeeID: a.employeeID,
                    organizationID: a.organizationID,
                    newShiftID: shiftBId,
                    effectiveDate: parsedDate,
                    assignedBy: createdBy,
                    assignedByType: createdByType,
                })
            )
        );

        // Reassign all employees: B → A
        await Promise.all(
            assignmentsB.map(a =>
                reassignEmployee({
                    employeeID: a.employeeID,
                    organizationID: a.organizationID,
                    newShiftID: shiftAId,
                    effectiveDate: parsedDate,
                    assignedBy: createdBy,
                    assignedByType: createdByType,
                })
            )
        );

        // Record the group swap
        const record = await ShiftSwapGroup.create({
            organizationID: orgID,
            shiftAId,
            shiftBId,
            effectiveDate: parsedDate,
            reason: reason || '',
            status: 'Applied',
            employeesFromA: empIdsA,
            employeesFromB: empIdsB,
            createdBy,
            createdByType,
        });

        logAction(req, 'CREATE', 'ShiftSwapGroup', record._id, 'ShiftSwapGroup', {}, record.toObject(),
            `Shift group swap: ${shiftA.shiftName} ↔ ${shiftB.shiftName} — ${empIdsA.length} + ${empIdsB.length} employees swapped, effective ${effectiveDate}`);

        return res.status(201).json({
            success: true,
            message: `Shift swap applied: ${empIdsA.length} employees moved from ${shiftA.shiftName} → ${shiftB.shiftName}, ${empIdsB.length} employees moved from ${shiftB.shiftName} → ${shiftA.shiftName}`,
            data: record,
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET / — get all shift group swaps (org hierarchy)
// ─────────────────────────────────────────────────────────────────────────────
export const HandleGetShiftGroupSwaps = async (req, res) => {
    try {
        let query = {};
        if (req.Role !== 'Admin') {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            query.organizationID = { $in: [...(await resolveScopedOrgIds(req))] };
        }

        const records = await ShiftSwapGroup.find(query)
            .populate('shiftAId', 'shiftName shiftCode startTime endTime color')
            .populate('shiftBId', 'shiftName shiftCode startTime endTime color')
            .populate('employeesFromA', 'firstname lastname empCode')
            .populate('employeesFromB', 'firstname lastname empCode')
            .populate('createdBy', 'firstname lastname')
            .sort({ createdAt: -1 });

        return res.status(200).json({ success: true, data: records });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
