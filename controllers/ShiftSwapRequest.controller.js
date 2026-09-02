import { ShiftSwapRequest } from '../models/ShiftSwapRequest.model.js';
import { Employee } from '../models/Employee.model.js';
import { ShiftSchedule } from '../models/ShiftSchedule.model.js';
import { EmployeeShift } from '../models/EmployeeShift.model.js';
import { resolveScopedOrgIds } from '../utils/orgScopeGuard.js';
import { logAction } from '../utils/logger.js';

/** Helper: get or resolve the employee's current shift assignment for a given date */
const resolveShiftForDate = async (employeeID, date) => {
    try {
        // Check explicit ShiftSchedule first (override)
        const schedule = await ShiftSchedule.findOne({
            employeeID,
            date: { $eq: new Date(date) },
            type: 'Shift',
        }).select('shiftID');
        if (schedule?.shiftID) return schedule.shiftID;

        // Fall back to EmployeeShift assignment — rotation-aware (getShiftForDate),
        // not the assignment's static base shift. See Docs/SHIFT_HOW_IT_WORKS.md §3.
        const assignment = await EmployeeShift.getCurrentAssignment(employeeID, new Date(date));
        if (!assignment) return null;
        if (assignment.assignmentType === 'Rotating') {
            return (await assignment.getShiftForDate(new Date(date))) || null;
        }
        return assignment.shiftID || null;
    } catch {
        return null;
    }
};

/** Helper: upsert a ShiftSchedule record for the swap */
const applySwapSchedule = async ({ employeeID, organizationID, date, shiftID, reason, createdBy, createdByType }) => {
    const schedDate = new Date(date);
    schedDate.setUTCHours(0, 0, 0, 0);
    await ShiftSchedule.findOneAndUpdate(
        { employeeID, date: schedDate },
        {
            $set: {
                employeeID,
                organizationID,
                date: schedDate,
                shiftID,
                type: 'Shift',
                isOverride: true,
                overrideReason: reason || 'Shift Swap',
                status: 'Confirmed',
                createdBy,
                createdByType,
            },
        },
        { upsert: true, new: true }
    );
};

// ─────────────────────────────────────────────────────────────────────────────
// Employee: create a swap request
// ─────────────────────────────────────────────────────────────────────────────
export const HandleCreateSwapRequest = async (req, res) => {
    try {
        const requestedBy = req.EMid || req.userId;
        const { swapWithEmployee, swapDate, requesterReason } = req.body;

        if (!swapWithEmployee || !swapDate) {
            return res.status(400).json({ success: false, message: 'Swap-with employee and swap date are required' });
        }
        if (swapWithEmployee.toString() === requestedBy.toString()) {
            return res.status(400).json({ success: false, message: 'You cannot swap with yourself' });
        }

        const parsedDate = new Date(swapDate);
        if (isNaN(parsedDate)) return res.status(400).json({ success: false, message: 'Invalid swap date' });

        const requester = await Employee.findById(requestedBy);
        if (!requester) return res.status(404).json({ success: false, message: 'Employee not found' });

        const peer = await Employee.findById(swapWithEmployee);
        if (!peer) return res.status(404).json({ success: false, message: 'Target employee not found' });

        // Prevent duplicate active request for same pair + date
        const existing = await ShiftSwapRequest.findOne({
            requestedBy,
            swapWithEmployee,
            swapDate: parsedDate,
            status: { $in: ['Pending', 'PeerApproved'] },
        });
        if (existing) {
            return res.status(400).json({ success: false, message: 'An active swap request already exists for this date with the same employee' });
        }

        // Resolve current shifts
        const [reqShift, peerShift] = await Promise.all([
            resolveShiftForDate(requestedBy, parsedDate),
            resolveShiftForDate(swapWithEmployee, parsedDate),
        ]);

        const request = await ShiftSwapRequest.create({
            requestedBy,
            swapWithEmployee,
            swapDate: parsedDate,
            requestedByShiftID: reqShift,
            swapWithShiftID: peerShift,
            organizationID: requester.organizationID,
            requesterReason: requesterReason || '',
        });

        logAction(req, 'CREATE', 'ShiftSwapRequest', request._id, 'ShiftSwapRequest', {}, request.toObject(),
            `Swap request created by employee ${requestedBy} with ${swapWithEmployee} for ${swapDate}`);

        return res.status(201).json({ success: true, message: 'Swap request submitted successfully', data: request });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// Employee: get my swap requests (sent + received)
// ─────────────────────────────────────────────────────────────────────────────
export const HandleGetMySwapRequests = async (req, res) => {
    try {
        const employeeID = req.EMid || req.userId;

        const [sent, received] = await Promise.all([
            ShiftSwapRequest.find({ requestedBy: employeeID })
                .populate('swapWithEmployee', 'firstname lastname empCode')
                .populate('requestedByShiftID', 'shiftName shiftCode startTime endTime color')
                .populate('swapWithShiftID', 'shiftName shiftCode startTime endTime color')
                .sort({ createdAt: -1 }),
            ShiftSwapRequest.find({ swapWithEmployee: employeeID })
                .populate('requestedBy', 'firstname lastname empCode')
                .populate('requestedByShiftID', 'shiftName shiftCode startTime endTime color')
                .populate('swapWithShiftID', 'shiftName shiftCode startTime endTime color')
                .sort({ createdAt: -1 }),
        ]);

        return res.status(200).json({ success: true, data: { sent, received } });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// Employee: peer responds (approves/rejects) a received request
// ─────────────────────────────────────────────────────────────────────────────
export const HandlePeerRespondToSwap = async (req, res) => {
    try {
        const employeeID = req.EMid || req.userId;
        const { id } = req.params;
        const { peerStatus, peerRemark } = req.body;

        if (!['Approved', 'Rejected'].includes(peerStatus)) {
            return res.status(400).json({ success: false, message: 'Status must be Approved or Rejected' });
        }
        if (peerStatus === 'Rejected' && !peerRemark?.trim()) {
            return res.status(400).json({ success: false, message: 'Remark is required when rejecting' });
        }

        const request = await ShiftSwapRequest.findById(id);
        if (!request) return res.status(404).json({ success: false, message: 'Request not found' });

        if (request.swapWithEmployee.toString() !== employeeID.toString()) {
            return res.status(403).json({ success: false, message: 'You are not the target of this swap request' });
        }
        if (request.peerStatus !== 'Pending') {
            return res.status(400).json({ success: false, message: `Request already ${request.peerStatus} by peer` });
        }

        request.peerStatus = peerStatus;
        request.peerRemark = peerRemark || '';
        request.peerRespondedAt = new Date();

        if (peerStatus === 'Approved') {
            request.status = 'PeerApproved';
        } else {
            request.status = 'Rejected';
        }
        await request.save();

        logAction(req, 'UPDATE', 'ShiftSwapRequest', id, 'ShiftSwapRequest',
            { peerStatus: 'Pending' }, { peerStatus, status: request.status },
            `Peer ${peerStatus.toLowerCase()} swap request ${id}`);

        return res.status(200).json({ success: true, message: `Swap request ${peerStatus.toLowerCase()} by peer`, data: request });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// Employee: cancel own pending sent request
// ─────────────────────────────────────────────────────────────────────────────
export const HandleCancelSwapRequest = async (req, res) => {
    try {
        const employeeID = req.EMid || req.userId;
        const request = await ShiftSwapRequest.findById(req.params.id);
        if (!request) return res.status(404).json({ success: false, message: 'Request not found' });

        if (request.requestedBy.toString() !== employeeID.toString()) {
            return res.status(403).json({ success: false, message: 'Unauthorized' });
        }
        if (!['Pending', 'PeerApproved'].includes(request.status)) {
            return res.status(400).json({ success: false, message: `Cannot cancel a ${request.status} request` });
        }

        request.status = 'Rejected';
        request.approverRemark = 'Cancelled by requester';
        await request.save();

        return res.status(200).json({ success: true, message: 'Swap request cancelled', data: request });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// HR / Admin: get all swap requests (org hierarchy)
// ─────────────────────────────────────────────────────────────────────────────
export const HandleGetAllSwapRequests = async (req, res) => {
    try {
        let query = {};
        if (req.Role !== 'Admin') {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            query.organizationID = { $in: [...(await resolveScopedOrgIds(req))] };
        }

        const { status, month } = req.query;
        if (status && status !== 'All') query.status = status;
        if (month) {
            const [year, mo] = month.split('-').map(Number);
            query.swapDate = {
                $gte: new Date(year, mo - 1, 1),
                $lt: new Date(year, mo, 1),
            };
        }

        const requests = await ShiftSwapRequest.find(query)
            .populate('requestedBy', 'firstname lastname empCode organizationID')
            .populate('swapWithEmployee', 'firstname lastname empCode')
            .populate('requestedByShiftID', 'shiftName shiftCode startTime endTime color')
            .populate('swapWithShiftID', 'shiftName shiftCode startTime endTime color')
            .populate('approvedBy', 'firstname lastname')
            .sort({ createdAt: -1 });

        return res.status(200).json({ success: true, data: requests });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// HR / Admin: approve or reject a PeerApproved request
// ─────────────────────────────────────────────────────────────────────────────
export const HandleHRApproveSwap = async (req, res) => {
    try {
        const { id } = req.params;
        const { status, approverRemark } = req.body;

        if (!['Approved', 'Rejected'].includes(status)) {
            return res.status(400).json({ success: false, message: 'Status must be Approved or Rejected' });
        }
        if (status === 'Rejected' && !approverRemark?.trim()) {
            return res.status(400).json({ success: false, message: 'Remark is required when rejecting' });
        }

        const request = await ShiftSwapRequest.findById(id);
        if (!request) return res.status(404).json({ success: false, message: 'Request not found' });

        // Verify organization ownership (Hierarchy aware)
        if (req.Role !== "Admin" && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedOrgIds = [...(await resolveScopedOrgIds(req))];
            if (!allowedOrgIds.includes(request.organizationID.toString())) {
                return res.status(403).json({ success: false, message: 'You do not have permission to act on this swap request' });
            }
        }

        if (request.status !== 'PeerApproved') {
            return res.status(400).json({ success: false, message: `Request must be in PeerApproved state (current: ${request.status})` });
        }

        request.status = status;
        request.approvedBy = req.HRid || req.AdminId || req.userId;
        request.approvedByType = req.Role === 'Admin' ? 'Admin' : (req.Role === 'Manager' ? 'Employee' : 'HumanResources');
        request.approverRemark = approverRemark || '';
        request.approvedAt = new Date();
        await request.save();

        if (status === 'Approved') {
            // Apply swap to ShiftSchedule for both employees
            const createdBy = req.HRid || req.AdminId || req.userId;
            const createdByType = req.Role === 'Admin' ? 'Admin' : (req.Role === 'Manager' ? 'Manager' : 'HumanResources');

            await Promise.all([
                request.swapWithShiftID && applySwapSchedule({
                    employeeID: request.requestedBy,
                    organizationID: request.organizationID,
                    date: request.swapDate,
                    shiftID: request.swapWithShiftID,
                    reason: `Swap with ${request.swapWithEmployee}`,
                    createdBy,
                    createdByType,
                }),
                request.requestedByShiftID && applySwapSchedule({
                    employeeID: request.swapWithEmployee,
                    organizationID: request.organizationID,
                    date: request.swapDate,
                    shiftID: request.requestedByShiftID,
                    reason: `Swap with ${request.requestedBy}`,
                    createdBy,
                    createdByType,
                }),
            ]);
        }

        logAction(req, 'UPDATE', 'ShiftSwapRequest', id, 'ShiftSwapRequest',
            { status: 'PeerApproved' }, { status, approverRemark },
            `HR/Admin ${status.toLowerCase()} shift swap request ${id}`);

        return res.status(200).json({ success: true, message: `Swap request ${status.toLowerCase()} successfully`, data: request });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// HR / Admin: create a direct swap (bypasses peer approval — admin authority)
// ─────────────────────────────────────────────────────────────────────────────
export const HandleAdminCreateSwap = async (req, res) => {
    try {
        const { requestedBy, swapWithEmployee, swapDate, requesterReason } = req.body;

        if (!requestedBy || !swapWithEmployee || !swapDate) {
            return res.status(400).json({ success: false, message: 'Employee A, Employee B and swap date are required' });
        }
        if (requestedBy.toString() === swapWithEmployee.toString()) {
            return res.status(400).json({ success: false, message: 'Cannot swap an employee with themselves' });
        }

        const parsedDate = new Date(swapDate);
        if (isNaN(parsedDate)) return res.status(400).json({ success: false, message: 'Invalid swap date' });

        const [empA, empB] = await Promise.all([
            Employee.findById(requestedBy),
            Employee.findById(swapWithEmployee),
        ]);
        if (!empA || !empB) return res.status(404).json({ success: false, message: 'One or both employees not found' });

        // Verify organization ownership (Hierarchy aware)
        if (req.Role !== "Admin" && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedOrgIds = [...(await resolveScopedOrgIds(req))];
            if (!allowedOrgIds.includes(empA.organizationID.toString())) {
                return res.status(403).json({ success: false, message: 'You do not have permission to swap shifts for these employees' });
            }
        }

        // Cross-org swap allowed only when both employees share at least one reporting manager
        // (primary or matrix). This legitimises the "Child A and Child B share a lead" case
        // without opening unrestricted cross-org swapping.
        if (empA.organizationID.toString() !== empB.organizationID.toString()) {
            const aMgrIds = new Set([
                ...(empA.reportingManagerIDs || []).map(m => m.toString()),
                ...(empA.matrixManagerIDs || []).map(m => m.toString())
            ]);
            const bMgrIds = [
                ...(empB.reportingManagerIDs || []).map(m => m.toString()),
                ...(empB.matrixManagerIDs || []).map(m => m.toString())
            ];
            const sharedManager = bMgrIds.some(id => aMgrIds.has(id));
            if (!sharedManager) {
                return res.status(400).json({
                    success: false,
                    message: 'Cross-organization shift swap requires both employees to share a common reporting or matrix manager.'
                });
            }
        }

        const [shiftA, shiftB] = await Promise.all([
            resolveShiftForDate(requestedBy, parsedDate),
            resolveShiftForDate(swapWithEmployee, parsedDate),
        ]);

        const createdBy = req.HRid || req.AdminId || req.userId;
        const createdByType = req.Role === 'Admin' ? 'Admin' : (req.Role === 'Manager' ? 'Employee' : 'HumanResources');

        const request = await ShiftSwapRequest.create({
            requestedBy,
            swapWithEmployee,
            swapDate: parsedDate,
            requestedByShiftID: shiftA,
            swapWithShiftID: shiftB,
            organizationID: empA.organizationID,
            requesterReason: requesterReason || 'Direct swap by HR/Admin',
            peerStatus: 'Approved',
            peerRemark: 'Auto-approved by HR/Admin',
            peerRespondedAt: new Date(),
            status: 'Approved',
            approvedBy: createdBy,
            approvedByType: createdByType,
            approverRemark: 'Direct swap created by HR/Admin',
            approvedAt: new Date(),
        });

        // Apply schedule overrides immediately
        await Promise.all([
            shiftB && applySwapSchedule({ employeeID: requestedBy, organizationID: empA.organizationID, date: parsedDate, shiftID: shiftB, reason: 'Admin-assigned swap', createdBy, createdByType }),
            shiftA && applySwapSchedule({ employeeID: swapWithEmployee, organizationID: empA.organizationID, date: parsedDate, shiftID: shiftA, reason: 'Admin-assigned swap', createdBy, createdByType }),
        ]);

        logAction(req, 'CREATE', 'ShiftSwapRequest', request._id, 'ShiftSwapRequest', {}, request.toObject(),
            `Admin/HR directly created swap between ${requestedBy} and ${swapWithEmployee} for ${swapDate}`);

        return res.status(201).json({ success: true, message: 'Shift swap applied successfully', data: request });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
