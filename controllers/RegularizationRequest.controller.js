import { RegularizationRequest } from '../models/RegularizationRequest.model.js';
import { Attendance } from '../models/Attendance.model.js';
import { WorkingHours } from '../models/WorkingHours.model.js';
import { Admin } from '../models/Admin.model.js';
import { HumanResources } from '../models/HR.model.js';
import { Employee } from '../models/Employee.model.js';
import { logAction } from '../utils/logger.js';
import { resolveScopedOrgIds, guardOrgScope } from '../utils/orgScopeGuard.js';
import { resolveManagedEmployeeIDs, getActiveDelegatorIDs } from '../utils/managerTeamScope.js';

// ─────────────────────────────────────────────
// EMPLOYEE: Submit a regularization request
// ─────────────────────────────────────────────
export const CreateRegularizationRequest = async (req, res) => {
    try {
        const employeeID = req.EMid;
        const organizationID = req.ORGID;
        const { date, reason, requestType, requestedCheckIn, requestedCheckOut, requestedStatus } = req.body;

        if (!date || !reason || !requestType) {
            return res.status(400).json({ success: false, message: 'date, reason, and requestType are required.' });
        }

        // Reject an impossible time pair at submission — same rule/message as the
        // approval-time guard (see HandleUpdateRegularizationStatus), so a mistaken AM/PM
        // never even reaches a manager's approval queue.
        if (requestedCheckIn && requestedCheckOut) {
            const [inH, inM] = requestedCheckIn.split(':').map(Number);
            const [outH, outM] = requestedCheckOut.split(':').map(Number);
            if (outH * 60 + outM <= inH * 60 + inM) {
                return res.status(400).json({
                    success: false,
                    message: 'Requested check-out time cannot be at or before the check-in time — check the AM/PM on both fields.'
                });
            }
        }

        const reqDate = new Date(date);
        reqDate.setUTCHours(0, 0, 0, 0); // stored + queried as a calendar day → UTC-midnight (matches Attendance.date)
        const today = new Date();
        today.setHours(23, 59, 59, 999); // local "now" — comparison only

        if (reqDate > today) {
            return res.status(400).json({ success: false, message: 'Cannot regularize a future date.' });
        }

        // Build monthYear key
        const monthYear = `${reqDate.getFullYear()}-${String(reqDate.getMonth() + 1).padStart(2, '0')}`;

        // Check monthly limit
        const config = await WorkingHours.getActiveConfig(organizationID);
        const maxPerMonth = config?.maxRegularizationsPerMonth ?? 2;

        if (maxPerMonth > 0) {
            const countThisMonth = await RegularizationRequest.countDocuments({
                employeeID,
                monthYear,
                status: { $in: ['Pending', 'Approved'] }
            });
            if (countThisMonth >= maxPerMonth) {
                return res.status(400).json({
                    success: false,
                    message: `You have reached the maximum of ${maxPerMonth} regularization request(s) for this month.`
                });
            }
        }

        // Check for duplicate pending request for same date
        const existing = await RegularizationRequest.findOne({
            employeeID,
            date: reqDate,
            status: 'Pending'
        });
        if (existing) {
            return res.status(400).json({ success: false, message: 'A pending regularization request already exists for this date.' });
        }

        const request = new RegularizationRequest({
            employeeID,
            organizationID,
            date: reqDate,
            monthYear,
            reason,
            requestType,
            requestedCheckIn: requestedCheckIn || null,
            requestedCheckOut: requestedCheckOut || null,
            requestedStatus: requestedStatus || 'Present',
        });

        await request.save();

        // Fire-and-forget: notify the employee's managers (legacy + Team entity union)
        try {
            const { default: NotificationService } = await import('../utils/NotificationService.js');
            const { resolveEmployeeManagers } = await import('../utils/managerTeamScope.js');
            const emp = await Employee.findById(employeeID).select('firstname lastname reportingManagerIDs matrixManagerIDs organizationID').lean();
            if (emp) {
                const { primaryIds, matrixIds } = await resolveEmployeeManagers(emp);
                const empName = `${emp.firstname || ''} ${emp.lastname || ''}`.trim();
                const dateStr = reqDate.toLocaleDateString('en-IN');
                const recipients = [...primaryIds, ...matrixIds];
                if (recipients.length) {
                    await NotificationService.emit({
                        type: 'regularizationApplied',
                        orgID: emp.organizationID,
                        title: 'Regularization Request',
                        body: `${empName} requested attendance regularization for ${dateStr}`,
                        recipients: recipients.map(id => ({ user: id, userType: 'Employee' })),
                        link: '/manager/regularization-requests',
                        relatedModel: 'RegularizationRequest',
                        relatedId: request._id,
                    });
                }
            }
        } catch (_) { /* non-fatal */ }

        logAction(req, 'CREATE', 'Regularization', request._id, 'RegularizationRequest', {}, request.toObject(),
            `Regularization requested for ${reqDate.toDateString()}`);

        res.status(201).json({ success: true, message: 'Regularization request submitted.', data: request });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─────────────────────────────────────────────
// EMPLOYEE: Get own requests
// ─────────────────────────────────────────────
export const GetMyRegularizationRequests = async (req, res) => {
    try {
        const employeeID = req.EMid;
        const requests = await RegularizationRequest.find({ employeeID })
            .sort({ date: -1 })
            .lean();
        res.status(200).json({ success: true, data: requests });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─────────────────────────────────────────────
// HR / ADMIN: Get all requests for the org
// ─────────────────────────────────────────────
export const GetAllRegularizationRequests = async (req, res) => {
    try {
        const { status, month } = req.query; // optional filters

        // Build allowed org list:
        // - If a specific org is selected, filter by that org.
        // - Admin without a selection: see everything globally.
        // - HR/others without a selection: their own org + descendants.
        const filter = {};
        if (req.query.organizationID && req.query.organizationID !== 'all') {
            filter.organizationID = req.query.organizationID;
        } else if (req.Role !== 'Admin') {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            filter.organizationID = { $in: [...(await resolveScopedOrgIds(req))] };
        }

        if (status && status !== 'All') filter.status = status;
        if (month) filter.monthYear = month; // e.g. "2026-03"

        const requests = await RegularizationRequest.find(filter)
            .populate('employeeID', 'firstname lastname empCode email')
            .populate('organizationID', 'name')
            .sort({ createdAt: -1 })
            .lean();

        res.status(200).json({ success: true, data: requests });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─────────────────────────────────────────────
// MANAGER: Get team requests
// ─────────────────────────────────────────────
export const GetTeamRegularizationRequests = async (req, res) => {
    try {
        const managerID = req.EMid;
        const { status, month } = req.query;

        // Get employee IDs under this manager (primary + matrix)
        const { Employee } = await import('../models/Employee.model.js');
        const teamMembers = await Employee.find(
            { $or: [{ reportingManagerIDs: managerID }, { matrixManagerIDs: managerID }] },
            '_id reportingManagerIDs'
        ).lean();
        const teamIDs = teamMembers.map(e => e._id);

        // Primary subordinates = reportingManagerIDs contains this manager; everyone else
        // in teamIDs is matrix-only (read-only). Same primarySet diff pattern as
        // GenerateRequest.controller.js's team-fetch handler.
        const mgrStr = managerID?.toString();
        const primarySet = new Set(teamMembers
            .filter(e => (e.reportingManagerIDs || []).some(id => id?.toString() === mgrStr))
            .map(e => e._id.toString()));

        const filter = { employeeID: { $in: teamIDs } };
        if (status && status !== 'All') filter.status = status;
        if (month) filter.monthYear = month;

        const requests = await RegularizationRequest.find(filter)
            .populate('employeeID', 'firstname lastname empCode email')
            .populate('organizationID', 'name')
            .sort({ createdAt: -1 })
            .lean();

        const data = requests.map(r => ({
            ...r,
            isMatrixOnly: !primarySet.has(r.employeeID?._id?.toString()),
        }));

        res.status(200).json({ success: true, data });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─────────────────────────────────────────────
// Shared: Approve or Reject
// ─────────────────────────────────────────────
export const UpdateRegularizationStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const { status, remark } = req.body;

        if (!['Approved', 'Rejected'].includes(status)) {
            return res.status(400).json({ success: false, message: 'status must be Approved or Rejected.' });
        }

        const request = await RegularizationRequest.findById(id);
        if (!request) return res.status(404).json({ success: false, message: 'Request not found.' });
        if (request.status !== 'Pending') {
            return res.status(400).json({ success: false, message: 'Only pending requests can be actioned.' });
        }

        // Authorization: this handler is shared by /update-status (HR/Admin) and
        // /manager-update-status (Employee-as-manager). HR/Admin must have the request's
        // org in scope; a Manager may only action requests from their OWN team
        // (approval authority = primarySet, per utils/managerTeamScope.js) — previously
        // any Manager could approve/reject any employee's request in any org.
        if (req.AdminId || req.HRid) {
            if (!(await guardOrgScope(req, res, request.organizationID))) return;
        } else if (req.EMid) {
            const { primarySet } = await resolveManagedEmployeeIDs(req.EMid);
            let authorized = primarySet.has(request.employeeID.toString());
            // Also authorized via an active ATTENDANCE/WFH/ALL Approval Delegation — both
            // ATTENDANCE and WFH cover this whole module (plain regularization and WFH/OD
            // both live in this same collection, split only by `requestType`, not a
            // separate module — matches the same collapse in UnifiedApprovals.controller.js's
            // DELEGATION_TYPE_MODULES).
            if (!authorized) {
                const delegatorIDs = [
                    ...await getActiveDelegatorIDs(req.EMid, 'ATTENDANCE'),
                    ...await getActiveDelegatorIDs(req.EMid, 'WFH'),
                ];
                if (delegatorIDs.length) {
                    const teams = await Promise.all(delegatorIDs.map(id => resolveManagedEmployeeIDs(id)));
                    authorized = teams.some(t => t.primarySet.has(request.employeeID.toString()));
                }
            }
            if (!authorized) {
                return res.status(403).json({ success: false, message: 'You are not authorized to action this request.' });
            }
        }

        // WorkingHours.attendanceApprovalType — 'Manager-Only' means exactly that: the
        // requester's own reporting manager signs off, not anyone holding the org-wide
        // ATTENDANCE_REGULARIZE permission. The setting has had a live dropdown in
        // Organization Working Hours since it was added but nothing ever read it, so
        // choosing 'Manager-Only' silently changed nothing. Admin still bypasses, as
        // everywhere else. req.EMid callers already passed the primary-manager/delegate
        // check above, so they need no second test here.
        if (req.HRid) {
            const whConfig = await WorkingHours.getActiveConfig(request.organizationID);
            if (whConfig?.attendanceApprovalType === 'Manager-Only') {
                return res.status(403).json({
                    success: false,
                    message: "This organization is set to Manager-Only attendance approval — only the employee's reporting manager can action this request."
                });
            }
        }

        // Pre-validate: an approval that would leave check-out at or before check-in silently
        // corrupts the attendance log below (that write has no such guard, unlike the live
        // check-in/check-out endpoint's checkOutLogError) — reject it here, before request.status
        // is flipped to 'Approved', instead of writing a bad log and leaving the request stuck
        // Approved with no way to retry.
        let existingAttendance = null;
        if (status === 'Approved') {
            const dateStart = new Date(request.date);
            dateStart.setUTCHours(0, 0, 0, 0); // request.date is UTC-midnight → match range in UTC
            const dateEnd = new Date(request.date);
            dateEnd.setUTCHours(23, 59, 59, 999);
            existingAttendance = await Attendance.findOne({
                employee: request.employeeID,
                date: { $gte: dateStart, $lte: dateEnd }
            });

            let effectiveCheckIn = existingAttendance?.logs?.[0]?.checkIn || null;
            if (request.requestedCheckIn) {
                const [h, m] = request.requestedCheckIn.split(':').map(Number);
                effectiveCheckIn = new Date(request.date);
                effectiveCheckIn.setHours(h, m, 0, 0);
            }

            let effectiveCheckOut = existingAttendance?.logs?.length
                ? existingAttendance.logs[existingAttendance.logs.length - 1].checkOut
                : null;
            if (request.requestedCheckOut) {
                const [h, m] = request.requestedCheckOut.split(':').map(Number);
                effectiveCheckOut = new Date(request.date);
                effectiveCheckOut.setHours(h, m, 0, 0);
            }

            if (effectiveCheckIn && effectiveCheckOut && effectiveCheckOut <= effectiveCheckIn) {
                return res.status(400).json({
                    success: false,
                    message: 'Requested check-out time cannot be at or before the check-in time — check the AM/PM on both fields.'
                });
            }
        }

        // Determine approver identity from auth-middleware-set IDs
        let approverID = null, approverType = null, approverName = '';
        if (req.AdminId) {
            approverID = req.AdminId;
            approverType = 'Admin';
            const a = await Admin.findById(req.AdminId).select('firstname lastname').lean();
            if (a) approverName = `${a.firstname || ''} ${a.lastname || ''}`.trim();
        } else if (req.HRid) {
            approverID = req.HRid;
            approverType = 'HumanResources';
            const h = await HumanResources.findById(req.HRid).select('firstname lastname').lean();
            if (h) approverName = `${h.firstname || ''} ${h.lastname || ''}`.trim();
        } else if (req.EMid) {
            approverID = req.EMid;
            approverType = 'Employee';
            const e = await Employee.findById(req.EMid).select('firstname lastname').lean();
            if (e) approverName = `${e.firstname || ''} ${e.lastname || ''}`.trim();
        }

        request.status = status;
        request.remark = remark || '';
        request.approvedBy = approverID;
        request.approvedByType = approverType;
        request.approvedByName = approverName;
        await request.save();

        // If approved → update the attendance record
        if (status === 'Approved') {
            let attendance = existingAttendance;

            const overrideMap = {
                'Present': 'Present',
                'Half Day': 'Half Day',
                'WFH': 'WFH',
                'OD': 'OD',
            };

            if (attendance) {
                // Update overrideStatus
                attendance.overrideStatus = overrideMap[request.requestedStatus] || 'Present';

                // Fix check-in time if provided
                if (request.requestedCheckIn && attendance.logs && attendance.logs.length > 0) {
                    const [h, m] = request.requestedCheckIn.split(':').map(Number);
                    const newCheckIn = new Date(request.date);
                    newCheckIn.setHours(h, m, 0, 0);
                    attendance.logs[0].checkIn = newCheckIn;
                }
                // Fix check-out time if provided
                if (request.requestedCheckOut && attendance.logs && attendance.logs.length > 0) {
                    const lastLog = attendance.logs[attendance.logs.length - 1];
                    const [h, m] = request.requestedCheckOut.split(':').map(Number);
                    const newCheckOut = new Date(request.date);
                    newCheckOut.setHours(h, m, 0, 0);
                    lastLog.checkOut = newCheckOut;
                }

                await attendance.save();
            } else {
                // No attendance record exists → create a minimal one
                if (request.requestedCheckIn) {
                    const [h, m] = request.requestedCheckIn.split(':').map(Number);
                    const checkInTime = new Date(request.date);
                    checkInTime.setHours(h, m, 0, 0);

                    let checkOutTime = null;
                    if (request.requestedCheckOut) {
                        const [ho, mo] = request.requestedCheckOut.split(':').map(Number);
                        checkOutTime = new Date(request.date);
                        checkOutTime.setHours(ho, mo, 0, 0);
                    }

                    attendance = new Attendance({
                        employee: request.employeeID,
                        organizationID: request.organizationID,
                        date: request.date,
                        overrideStatus: overrideMap[request.requestedStatus] || 'Present',
                        logs: [{
                            checkIn: checkInTime,
                            checkOut: checkOutTime,
                        }]
                    });
                    await attendance.save();
                } else {
                    // No check-in time provided → just set overrideStatus if record exists or skip
                    // Create a record with overrideStatus only
                    attendance = new Attendance({
                        employee: request.employeeID,
                        organizationID: request.organizationID,
                        date: request.date,
                        overrideStatus: overrideMap[request.requestedStatus] || 'Present',
                        logs: []
                    });
                    await attendance.save();
                }
            }
        }

        logAction(req, status === 'Approved' ? 'APPROVE' : 'REJECT', 'Regularization', id, 'RegularizationRequest', {}, { status, remark },
            `Regularization request ${status.toLowerCase()}`);

        // Fire-and-forget: notify the employee of approval/rejection
        try {
            const { default: NotificationService } = await import('../utils/NotificationService.js');
            const dateStr = new Date(request.date).toLocaleDateString('en-IN');
            const verb = status === 'Approved' ? 'approved' : 'rejected';
            await NotificationService.emit({
                type: status === 'Approved' ? 'regularizationApproved' : 'regularizationRejected',
                orgID: request.organizationID,
                title: `Regularization ${status}`,
                body: `Your regularization for ${dateStr} was ${verb} by ${approverName || approverType}${remark ? ` — "${remark}"` : ''}`,
                recipients: [{ user: request.employeeID, userType: 'Employee' }],
                link: '/dashboard/regularization',
                relatedModel: 'RegularizationRequest',
                relatedId: request._id,
                priority: status === 'Rejected' ? 'high' : 'normal',
            });
        } catch (_) { /* non-fatal */ }

        res.status(200).json({ success: true, message: `Request ${status.toLowerCase()} successfully.`, data: request });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─────────────────────────────────────────────
// EMPLOYEE: Cancel own pending request
// ─────────────────────────────────────────────
export const CancelRegularizationRequest = async (req, res) => {
    try {
        const { id } = req.params;
        const employeeID = req.EMid;

        const request = await RegularizationRequest.findOne({ _id: id, employeeID });
        if (!request) return res.status(404).json({ success: false, message: 'Request not found.' });
        if (request.status !== 'Pending') {
            return res.status(400).json({ success: false, message: 'Only pending requests can be cancelled.' });
        }

        request.status = 'Rejected';
        request.remark = 'Cancelled by employee';
        await request.save();

        // PII_SECURITY_HARDENING_PLAN.md — DigitalBrandAI gap accounting: this was the one
        // status-changing RegularizationRequest handler with no audit trail at all — its
        // sibling UpdateRegularizationStatus (approve/reject) already logs this action/module.
        logAction(req, "CANCEL", "Regularization", id, "RegularizationRequest",
            {}, { status: 'Rejected', remark: 'Cancelled by employee' },
            `Employee cancelled their own regularization request`)

        res.status(200).json({ success: true, message: 'Request cancelled.' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
