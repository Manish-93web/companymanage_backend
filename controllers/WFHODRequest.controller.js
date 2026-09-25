import { WFHODRequest } from "../models/WFHODRequest.model.js";
import { Employee } from "../models/Employee.model.js";
import { HumanResources } from "../models/HR.model.js";
import { Admin } from "../models/Admin.model.js";
import { Attendance } from "../models/Attendance.model.js";
import { WorkingHours } from "../models/WorkingHours.model.js";
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js";
import { logAction } from "../utils/logger.js";
import { randomUUID } from "crypto";

/**
 * POST /api/v1/wfh-od-request/
 * Employee submits a WFH or OD request for a specific date. (unchanged — mobile safe)
 */
export const HandleCreateWFHODRequest = async (req, res) => {
    try {
        const { date, requestType, reason, clientLocation } = req.body;
        const employeeId = req.EMid || req.userId;

        if (!date || !requestType || !reason?.trim()) {
            return res.status(400).json({ success: false, message: "Date, request type, and reason are required" });
        }

        if (!['WFH', 'OD'].includes(requestType)) {
            return res.status(400).json({ success: false, message: "Request type must be WFH or OD" });
        }

        if (requestType === 'OD' && !clientLocation?.trim()) {
            return res.status(400).json({ success: false, message: "Client location is required for On-Duty requests" });
        }

        const employee = await Employee.findById(employeeId).select("organizationID firstname lastname reportingManagerIDs matrixManagerIDs");
        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" });
        }

        // Normalize date to start-of-day to avoid time-zone index mismatches
        const normalizedDate = new Date(date);
        normalizedDate.setUTCHours(0, 0, 0, 0);

        // Remove any previously rejected request for this date so employee can reapply
        await WFHODRequest.deleteMany({ employee: employeeId, date: normalizedDate, status: "Rejected" });

        const request = await WFHODRequest.create({
            employee: employeeId,
            date: normalizedDate,
            requestType,
            reason: reason.trim(),
            clientLocation: clientLocation?.trim() || "",
            organizationID: employee.organizationID,
            status: 'Pending'
        });

        logAction(req, "CREATE", "WFHODRequest", request._id, "WFHODRequest", {}, request.toObject(),
            `${requestType} request created by employee ${employeeId} for ${normalizedDate.toDateString()}`
        );

        // Notify primary managers as approvers; matrix FYI
        try {
            const { default: NotificationService } = await import("../utils/NotificationService.js");
            const empName = `${employee.firstname} ${employee.lastname || ""}`.trim();
            const primaryIds = (employee.reportingManagerIDs || []).map(id => id.toString());
            const matrixIds = (employee.matrixManagerIDs || []).map(id => id.toString()).filter(id => !primaryIds.includes(id));
            const dayLabel = normalizedDate.toLocaleDateString('en-IN');
            if (primaryIds.length > 0) {
                await NotificationService.emit({
                    type: "wfhodApplied", orgID: employee.organizationID,
                    title: `${requestType} Request`,
                    body: `${empName} requested ${requestType} for ${dayLabel}.`,
                    recipients: primaryIds.map(id => ({ user: id })),
                    link: "/team-wfh-od", relatedModel: "WFHODRequest", relatedId: request._id,
                });
            }
            if (matrixIds.length > 0) {
                await NotificationService.emit({
                    type: "wfhodApplied", orgID: employee.organizationID,
                    title: `${requestType} Request (FYI)`,
                    body: `${empName} (matrix report) requested ${requestType} for ${dayLabel}. Primary manager will approve.`,
                    recipients: matrixIds.map(id => ({ user: id })),
                    link: "/team-wfh-od", relatedModel: "WFHODRequest", relatedId: request._id,
                });
            }
        } catch (_) { /* non-fatal */ }

        return res.status(201).json({ success: true, message: `${requestType} request submitted successfully`, data: request });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(400).json({ success: false, message: "A WFH/OD request already exists for this date" });
        }
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * POST /api/v1/wfh-od-request/range
 * Employee submits a WFH or OD request for a date range (web only).
 * Creates one document per day; duplicate dates are silently skipped.
 * Body: { startDate, endDate, requestType, reason, clientLocation }
 */
export const HandleCreateWFHODRangeRequest = async (req, res) => {
    try {
        const { startDate, endDate, requestType, reason, clientLocation } = req.body;
        const employeeId = req.EMid || req.userId;

        if (!startDate || !endDate || !requestType || !reason?.trim()) {
            return res.status(400).json({ success: false, message: "startDate, endDate, request type, and reason are required" });
        }

        if (!['WFH', 'OD'].includes(requestType)) {
            return res.status(400).json({ success: false, message: "Request type must be WFH or OD" });
        }

        if (requestType === 'OD' && !clientLocation?.trim()) {
            return res.status(400).json({ success: false, message: "Client location is required for On-Duty requests" });
        }

        const employee = await Employee.findById(employeeId).select("organizationID firstname lastname");
        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" });
        }

        const start = new Date(startDate);
        start.setUTCHours(0, 0, 0, 0);
        const end = new Date(endDate);
        end.setUTCHours(0, 0, 0, 0);

        if (start > end) {
            return res.status(400).json({ success: false, message: "startDate must be on or before endDate" });
        }

        const groupId = randomUUID();
        const dates = [];
        const cursor = new Date(start);
        while (cursor <= end) {
            dates.push(new Date(cursor));
            cursor.setDate(cursor.getDate() + 1);
        }

        // Remove previously rejected requests for these dates so employee can reapply
        await WFHODRequest.deleteMany({ employee: employeeId, date: { $in: dates }, status: "Rejected" });

        const docs = dates.map(d => ({
            employee: employeeId,
            date: d,
            requestType,
            reason: reason.trim(),
            clientLocation: clientLocation?.trim() || "",
            organizationID: employee.organizationID,
            status: 'Pending',
            groupId
        }));

        let inserted = [];
        let skipped = 0;
        try {
            inserted = await WFHODRequest.insertMany(docs, { ordered: false });
        } catch (bulkErr) {
            if (bulkErr.name === 'MongoBulkWriteError') {
                inserted = bulkErr.insertedDocs || [];
                skipped = bulkErr.writeErrors?.length || 0;
            } else {
                throw bulkErr;
            }
        }

        if (inserted.length === 0) {
            return res.status(400).json({ success: false, message: "All dates in the selected range already have a WFH/OD request" });
        }

        logAction(req, "CREATE_RANGE", "WFHODRequest", null, "WFHODRequest", {}, { count: inserted.length, groupId },
            `${requestType} range request by employee ${employeeId}: ${inserted.length} created, ${skipped} skipped (${start.toDateString()} – ${end.toDateString()})`
        );

        const skippedMsg = skipped > 0 ? ` (${skipped} date${skipped > 1 ? 's' : ''} already had a request and were skipped)` : '';
        return res.status(201).json({
            success: true,
            message: `${requestType} request submitted for ${inserted.length} day${inserted.length > 1 ? 's' : ''}${skippedMsg}`,
            data: inserted
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * GET /api/v1/wfh-od-request/my-requests
 * Employee views their own WFH/OD requests.
 */
export const HandleGetMyWFHODRequests = async (req, res) => {
    try {
        const employeeId = req.EMid || req.userId;
        const { status, requestType, startDate, endDate } = req.query;

        const query = { employee: employeeId };

        if (status && status !== 'All') query.status = status;
        if (requestType && requestType !== 'All') query.requestType = requestType;
        if (startDate || endDate) {
            query.date = {};
            if (startDate) query.date.$gte = new Date(startDate);
            if (endDate) {
                const end = new Date(endDate);
                end.setUTCHours(23, 59, 59, 999);
                query.date.$lte = end;
            }
        }

        const requests = await WFHODRequest.find(query)
            .sort({ date: -1 });

        return res.status(200).json({ success: true, data: requests });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * GET /api/v1/wfh-od-request/all
 * HR/Admin/Manager views WFH/OD requests scoped by role.
 * Manager: sees only their direct reportees' requests.
 */
export const HandleGetAllWFHODRequests = async (req, res) => {
    try {
        const query = {};

        let primarySubIds = null;
        if (req.Role === "Manager") {
            // Subordinate match authorises visibility regardless of org. Matrix included
            // for visibility; approval endpoint restricts to primary.
            const managerId = req.EMid || req.userId;
            const subs = await Employee.find({
                $or: [{ reportingManagerIDs: managerId }, { matrixManagerIDs: managerId }]
            }).select("_id reportingManagerIDs");
            const mgrStr = managerId?.toString();
            primarySubIds = new Set(subs
                .filter(s => (s.reportingManagerIDs || []).some(id => id.toString() === mgrStr))
                .map(s => s._id.toString()));
            query.employee = { $in: subs.map(s => s._id) };
        } else if (req.Role !== "Admin") {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
            query.organizationID = { $in: allowedOrgIDs };
        }

        const { status, requestType, startDate, endDate, employeeID } = req.query;

        if (status && status !== 'All') query.status = status;
        if (requestType && requestType !== 'All') query.requestType = requestType;
        if (employeeID) query.employee = employeeID;
        if (startDate || endDate) {
            query.date = {};
            if (startDate) query.date.$gte = new Date(startDate);
            if (endDate) {
                const end = new Date(endDate);
                end.setUTCHours(23, 59, 59, 999);
                query.date.$lte = end;
            }
        }

        const requests = await WFHODRequest.find(query)
            .populate("employee", "firstname lastname empCode email organizationID")
            .populate("organizationID", "name")
            .populate("approvedBy", "firstname lastname")
            .sort({ createdAt: -1 })
            .lean();

        // Bulk fetch attendanceApprovalEnabled per unique org (one DB query per unique org)
        const uniqueOrgIds = [...new Set(requests.map(r => r.organizationID?._id?.toString()).filter(Boolean))];
        const whConfigs = await WorkingHours.find({ organizationID: { $in: uniqueOrgIds } })
            .select("organizationID attendanceApprovalEnabled").lean();
        const approvalMap = {};
        for (const c of whConfigs) approvalMap[c.organizationID.toString()] = c.attendanceApprovalEnabled === true;

        const data = requests.map(r => {
            const orgKey = r.organizationID?._id?.toString();
            const requiresApproval = approvalMap[orgKey] ?? false;
            const isMatrixOnly = primarySubIds ? !primarySubIds.has(r.employee?._id?.toString()) : false;
            return { ...r, requiresApproval, isMatrixOnly };
        });

        return res.status(200).json({ success: true, data });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * PATCH /api/v1/wfh-od-request/update-status
 * HR/Admin/Manager approves or rejects a WFH/OD request.
 * On approval: upserts the Attendance record for that date with overrideStatus = WFH | OD.
 */
export const HandleUpdateWFHODStatus = async (req, res) => {
    try {
        const { requestId, status, remark } = req.body;

        if (!requestId || !status) {
            return res.status(400).json({ success: false, message: "Request ID and status are required" });
        }

        if (!['Approved', 'Rejected'].includes(status)) {
            return res.status(400).json({ success: false, message: "Status must be Approved or Rejected" });
        }

        if (status === 'Rejected' && !remark?.trim()) {
            return res.status(400).json({ success: false, message: "Remark is required for rejection" });
        }

        const request = await WFHODRequest.findById(requestId);
        if (!request) {
            return res.status(404).json({ success: false, message: "Request not found" });
        }

        if (req.Role === "Manager") {
            // Manager approves only primary subordinates; matrix is read-only. Cross-org OK.
            const managerId = req.EMid || req.userId;
            const isPrimary = await Employee.exists({ _id: request.employee, reportingManagerIDs: managerId });
            if (!isPrimary) {
                return res.status(403).json({ success: false, message: "You can only approve requests from your primary subordinates." });
            }
        } else if (req.Role !== "Admin") {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
            if (!allowedOrgIDs.some(id => id.toString() === request.organizationID.toString())) {
                return res.status(403).json({ success: false, message: "Unauthorized access to this request" });
            }
        }

        // WorkingHours.attendanceApprovalType 'Manager-Only' — mirrors the identical guard in
        // RegularizationRequest.controller.js. Admin still bypasses; a Manager caller already
        // passed the primary-subordinate check above, so only HR needs blocking here.
        if (req.HRid) {
            const whConfig = await WorkingHours.getActiveConfig(request.organizationID);
            if (whConfig?.attendanceApprovalType === 'Manager-Only') {
                return res.status(403).json({
                    success: false,
                    message: "This organization is set to Manager-Only attendance approval — only the employee's reporting manager can action this request."
                });
            }
        }

        if (request.status !== 'Pending') {
            return res.status(400).json({ success: false, message: `Request is already ${request.status}` });
        }

        // Set approver info
        request.status = status;
        request.remark = remark || "";
        request.approvedBy = req.HRid || req.AdminId || req.EMid || req.userId;
        request.approvedAt = new Date();

        // req.user is never set by VerifyHRorAdminToken (the middleware on this route) — it
        // only carries req.HRid/req.EMid/req.Role — so `req.user?.firstname` was always
        // undefined here and approvedByName silently stayed "" for every Manager/HR approval
        // (only Admin's hardcoded literal ever rendered, and even that wasn't the real person's
        // name). Look the name up directly for all three roles instead.
        if (req.Role === "Admin") {
            request.approvedByType = "Admin";
            request.approvedByName = "System Admin";
            const admin = await Admin.findById(req.AdminId).select("firstname lastname");
            if (admin) request.approvedByName = `${admin.firstname} ${admin.lastname || ""}`.trim();
        } else if (req.Role === "Manager") {
            request.approvedByType = "Employee"; // Manager is an Employee with manager role
            const mgr = await Employee.findById(req.EMid || req.userId).select("firstname lastname");
            if (mgr) request.approvedByName = `${mgr.firstname} ${mgr.lastname || ""}`.trim();
        } else {
            request.approvedByType = "HumanResources";
            const hr = await HumanResources.findById(req.HRid || req.userId).select("firstname lastname");
            if (hr) request.approvedByName = `${hr.firstname} ${hr.lastname || ""}`.trim();
        }

        await request.save();

        if (status === 'Approved') {
            // Upsert the attendance record for the approved date
            const normalizedDate = new Date(request.date);
            normalizedDate.setUTCHours(0, 0, 0, 0);

            await Attendance.findOneAndUpdate(
                { employee: request.employee, date: normalizedDate },
                {
                    $set: {
                        overrideStatus: request.requestType, // 'WFH' or 'OD'
                        'overrideDetails.reason': `${request.requestType} approved: ${request.reason}`,
                        'overrideDetails.markedBy': request.approvedByName || req.Role,
                        'overrideDetails.markedByID': req.HRid || req.AdminId || req.userId,
                        'overrideDetails.markedAt': new Date(),
                        'overrideDetails.linkedWFHODRequestID': request._id,
                        organizationID: request.organizationID
                    }
                },
                { upsert: true, new: true, setDefaultsOnInsert: true }
            );
        }

        logAction(req, status === 'Approved' ? "APPROVE" : "REJECT", "WFHODRequest", requestId, "WFHODRequest",
            { status: 'Pending' },
            { status, remark: remark || "" },
            `${request.requestType} request ${status} for employee ${request.employee}`
        );

        // Fire-and-forget: notify the employee of approval/rejection
        try {
            const { default: NotificationService } = await import("../utils/NotificationService.js");
            const dateStr = new Date(request.date).toLocaleDateString('en-IN');
            const verb = status === 'Approved' ? 'approved' : 'rejected';
            await NotificationService.emit({
                type: status === 'Approved' ? 'wfhodApproved' : 'wfhodRejected',
                orgID: request.organizationID,
                title: `${request.requestType} Request ${status}`,
                body: `Your ${request.requestType} request for ${dateStr} was ${verb} by ${request.approvedByName || request.approvedByType}${remark ? ` — "${remark}"` : ''}`,
                recipients: [{ user: request.employee, userType: 'Employee' }],
                link: '/my-wfh-od-requests',
                relatedModel: 'WFHODRequest',
                relatedId: request._id,
                priority: status === 'Rejected' ? 'high' : 'normal',
            });
        } catch (_) { /* non-fatal */ }

        return res.status(200).json({
            success: true,
            message: `${request.requestType} request ${status} successfully`,
            data: request
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * DELETE /api/v1/wfh-od-request/:id
 * HR/Admin deletes a WFH/OD request. Also clears the linked attendance override if it was approved.
 */
export const HandleDeleteWFHODRequest = async (req, res) => {
    try {
        const { id } = req.params;

        const request = await WFHODRequest.findById(id);
        if (!request) {
            return res.status(404).json({ success: false, message: "Request not found" });
        }

        if (req.Role !== "Admin") {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
            if (!allowedOrgIDs.some(orgId => orgId.toString() === request.organizationID.toString())) {
                return res.status(403).json({ success: false, message: "Unauthorized" });
            }
        }

        // If it was approved, clear the attendance override
        if (request.status === 'Approved') {
            const normalizedDate = new Date(request.date);
            normalizedDate.setUTCHours(0, 0, 0, 0);

            await Attendance.findOneAndUpdate(
                {
                    employee: request.employee,
                    date: normalizedDate,
                    'overrideDetails.linkedWFHODRequestID': request._id
                },
                {
                    $set: {
                        overrideStatus: null,
                        'overrideDetails.reason': null,
                        'overrideDetails.markedBy': null,
                        'overrideDetails.markedByID': null,
                        'overrideDetails.markedAt': null,
                        'overrideDetails.linkedWFHODRequestID': null
                    }
                }
            );
        }

        await WFHODRequest.findByIdAndDelete(id);

        logAction(req, "DELETE", "WFHODRequest", id, "WFHODRequest", request.toObject(), {},
            `${request.requestType} request deleted for employee ${request.employee}`
        );

        return res.status(200).json({ success: true, message: "Request deleted successfully" });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * PATCH /api/v1/wfh-od-request/bulk-update-status
 * HR/Admin/Manager bulk approves or rejects multiple pending WFH/OD requests.
 * Body: { requestIds: string[], status: 'Approved'|'Rejected', remark: string }
 */
export const HandleBulkUpdateWFHODStatus = async (req, res) => {
    try {
        const { requestIds, status, remark } = req.body;

        if (!Array.isArray(requestIds) || requestIds.length === 0) {
            return res.status(400).json({ success: false, message: "requestIds array is required" });
        }

        if (!['Approved', 'Rejected'].includes(status)) {
            return res.status(400).json({ success: false, message: "Status must be Approved or Rejected" });
        }

        if (status === 'Rejected' && !remark?.trim()) {
            return res.status(400).json({ success: false, message: "Remark is required for bulk rejection" });
        }

        // Determine allowed org scope
        let allowedOrgIDs = null;
        let allowedEmployeeIDs = null;

        if (req.Role === "Manager") {
            // Bulk approval restricted to PRIMARY subordinates only (cross-org allowed)
            const teamMembers = await Employee.find({ reportingManagerIDs: req.EMid || req.userId }).select("_id");
            allowedEmployeeIDs = teamMembers.map(m => m._id.toString());
        } else if (req.Role !== "Admin") {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
        }

        const requests = await WFHODRequest.find({ _id: { $in: requestIds }, status: 'Pending' });

        // WorkingHours.attendanceApprovalType 'Manager-Only' — same guard as the single
        // endpoint (only matters when caller is HR; Admin bypasses, Manager already scoped to
        // primary subordinates above). MUST use getActiveConfig (hierarchy-aware, walks up to
        // the nearest ancestor with an active config) and NOT a flat WorkingHours.find — a
        // child org with no WorkingHours doc of its own inherits Manager-Only from its parent,
        // and a flat find would miss that entirely, letting HR bulk-approve right past it.
        // getActiveConfig is memory-cached per org (15 min), so this is cheap even per-org.
        let managerOnlyOrgIds = null;
        if (req.HRid) {
            const uniqueOrgIds = [...new Set(requests.map(r => r.organizationID.toString()))];
            const configs = await Promise.all(uniqueOrgIds.map(id => WorkingHours.getActiveConfig(id)));
            managerOnlyOrgIds = new Set(
                uniqueOrgIds.filter((id, i) => configs[i]?.attendanceApprovalType === 'Manager-Only')
            );
        }

        const approverId = req.HRid || req.AdminId || req.EMid || req.userId;
        let approvedByType = "HumanResources";
        let approvedByName = "";

        // req.user is never set by VerifyHRorAdminToken — see the identical note in
        // HandleUpdateWFHODStatus. Same approver for the whole batch, so resolved once here.
        if (req.Role === "Admin") {
            approvedByType = "Admin";
            approvedByName = "System Admin";
            const admin = await Admin.findById(req.AdminId).select("firstname lastname");
            if (admin) approvedByName = `${admin.firstname} ${admin.lastname || ""}`.trim();
        } else if (req.Role === "Manager") {
            approvedByType = "Employee";
            const mgr = await Employee.findById(req.EMid || req.userId).select("firstname lastname");
            if (mgr) approvedByName = `${mgr.firstname} ${mgr.lastname || ""}`.trim();
        } else {
            const hr = await HumanResources.findById(req.HRid || req.userId).select("firstname lastname");
            if (hr) approvedByName = `${hr.firstname} ${hr.lastname || ""}`.trim();
        }

        const results = { processed: 0, skipped: 0 };

        for (const request of requests) {
            // Authorization check
            if (allowedEmployeeIDs && !allowedEmployeeIDs.includes(request.employee.toString())) {
                results.skipped++;
                continue;
            }
            if (allowedOrgIDs && !allowedOrgIDs.includes(request.organizationID.toString())) {
                results.skipped++;
                continue;
            }
            if (managerOnlyOrgIds?.has(request.organizationID.toString())) {
                results.skipped++;
                continue;
            }

            request.status = status;
            request.remark = remark || "";
            request.approvedBy = approverId;
            request.approvedByType = approvedByType;
            request.approvedByName = approvedByName;
            request.approvedAt = new Date();
            await request.save();

            if (status === 'Approved') {
                const normalizedDate = new Date(request.date);
                normalizedDate.setUTCHours(0, 0, 0, 0);

                await Attendance.findOneAndUpdate(
                    { employee: request.employee, date: normalizedDate },
                    {
                        $set: {
                            overrideStatus: request.requestType,
                            'overrideDetails.reason': `${request.requestType} approved: ${request.reason}`,
                            'overrideDetails.markedBy': approvedByName || req.Role,
                            'overrideDetails.markedByID': approverId,
                            'overrideDetails.markedAt': new Date(),
                            'overrideDetails.linkedWFHODRequestID': request._id,
                            organizationID: request.organizationID
                        }
                    },
                    { upsert: true, new: true, setDefaultsOnInsert: true }
                );
            }

            // Fire-and-forget: notify the employee of approval/rejection
            try {
                const { default: NotificationService } = await import("../utils/NotificationService.js");
                const dateStr = new Date(request.date).toLocaleDateString('en-IN');
                const verb = status === 'Approved' ? 'approved' : 'rejected';
                await NotificationService.emit({
                    type: status === 'Approved' ? 'wfhodApproved' : 'wfhodRejected',
                    orgID: request.organizationID,
                    title: `${request.requestType} Request ${status}`,
                    body: `Your ${request.requestType} request for ${dateStr} was ${verb} by ${approvedByName || approvedByType}${remark ? ` — "${remark}"` : ''}`,
                    recipients: [{ user: request.employee, userType: 'Employee' }],
                    link: '/my-wfh-od-requests',
                    relatedModel: 'WFHODRequest',
                    relatedId: request._id,
                    priority: status === 'Rejected' ? 'high' : 'normal',
                });
            } catch (_) { /* non-fatal */ }

            results.processed++;
        }

        logAction(req, `BULK_${status.toUpperCase()}`, "WFHODRequest", null, "WFHODRequest", {}, { requestIds, status },
            `Bulk ${status}: ${results.processed} processed, ${results.skipped} skipped`
        );

        return res.status(200).json({
            success: true,
            message: `Bulk ${status}: ${results.processed} request(s) updated${results.skipped > 0 ? `, ${results.skipped} skipped (unauthorized)` : ''}`,
            data: results
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * POST /api/v1/wfh-od-request/admin-create
 * Admin / HR creates a WFH or OD entry on behalf of any employee (auto-approved, unchanged — mobile safe).
 * Hierarchy: Admin can mark any employee; HR can only mark employees in their org hierarchy.
 */
export const HandleAdminCreateWFHOD = async (req, res) => {
    try {
        const { employeeID, date, requestType, reason, clientLocation } = req.body;

        if (!employeeID || !date || !requestType || !reason?.trim()) {
            return res.status(400).json({ success: false, message: "Employee, date, type, and reason are required" });
        }

        if (!['WFH', 'OD'].includes(requestType)) {
            return res.status(400).json({ success: false, message: "Request type must be WFH or OD" });
        }

        if (requestType === 'OD' && !clientLocation?.trim()) {
            return res.status(400).json({ success: false, message: "Client location is required for On-Duty requests" });
        }

        const employee = await Employee.findById(employeeID).select("organizationID firstname lastname empCode status");
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });
        if (employee.status !== 'Active') return res.status(400).json({ success: false, message: "Employee is not active" });

        // Hierarchy check: Admin sees all; HR can only mark within their org hierarchy
        if (req.Role !== 'Admin') {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
            if (!allowedOrgIDs.includes(employee.organizationID.toString())) {
                return res.status(403).json({ success: false, message: "Not authorized for this employee's organization" });
            }
        }

        // WorkingHours.attendanceApprovalType 'Manager-Only' — this endpoint creates the
        // request already-Approved, i.e. skips approval entirely, so it's just as much a side
        // door around Manager-Only as the update-status endpoint would be. Admin bypasses.
        if (req.HRid) {
            const whConfig = await WorkingHours.getActiveConfig(employee.organizationID);
            if (whConfig?.attendanceApprovalType === 'Manager-Only') {
                return res.status(403).json({
                    success: false,
                    message: "This organization is set to Manager-Only attendance approval — only the employee's reporting manager can mark WFH/OD for them."
                });
            }
        }

        const normalizedDate = new Date(date);
        normalizedDate.setUTCHours(0, 0, 0, 0);

        const actorId = req.AdminId || req.HRid;
        const actorType = req.AdminId ? 'Admin' : 'HumanResources';
        // req.user is never set by VerifyHRorAdminToken — see the identical note in
        // HandleUpdateWFHODStatus. This route is Admin/HR-Admin only, never Manager. Look up
        // the real person's name in both cases — a generic "System Admin"/"HR" literal isn't
        // the actor, it's a label, and the whole point of this fix is showing who really did it.
        let actorName = req.AdminId ? 'System Admin' : 'HR';
        if (req.AdminId) {
            const admin = await Admin.findById(req.AdminId).select("firstname lastname");
            if (admin) actorName = `${admin.firstname} ${admin.lastname || ""}`.trim();
        } else if (req.HRid) {
            const hr = await HumanResources.findById(req.HRid).select("firstname lastname");
            if (hr) actorName = `${hr.firstname} ${hr.lastname || ""}`.trim();
        }

        const request = await WFHODRequest.create({
            employee: employeeID,
            date: normalizedDate,
            requestType,
            reason: reason.trim(),
            clientLocation: clientLocation?.trim() || "",
            organizationID: employee.organizationID,
            status: 'Approved',
            approvedBy: actorId,
            approvedByType: actorType,
            approvedByName: actorName,
            approvedAt: new Date(),
            remark: `${requestType} marked directly by ${actorType}`
        });

        // Immediately upsert attendance override (same as approval flow)
        await Attendance.findOneAndUpdate(
            { employee: employeeID, date: normalizedDate },
            {
                $set: {
                    overrideStatus: requestType,
                    'overrideDetails.reason': `${requestType} marked by ${actorName}: ${reason.trim()}`,
                    'overrideDetails.markedBy': actorName,
                    'overrideDetails.markedByID': actorId,
                    'overrideDetails.markedAt': new Date(),
                    'overrideDetails.linkedWFHODRequestID': request._id,
                    organizationID: employee.organizationID
                }
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );

        const populated = await WFHODRequest.findById(request._id)
            .populate("employee", "firstname lastname empCode email")
            .populate("organizationID", "name");

        logAction(req, "ADMIN_CREATE", "WFHODRequest", request._id, "WFHODRequest", {}, request.toObject(),
            `${requestType} marked by ${actorType} for ${employee.firstname} ${employee.lastname} (${employee.empCode}) on ${normalizedDate.toDateString()}`
        );

        return res.status(201).json({
            success: true,
            message: `${requestType} marked for ${employee.firstname} ${employee.lastname} on ${normalizedDate.toLocaleDateString('en-IN')}`,
            data: populated
        });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(400).json({ success: false, message: "A WFH/OD request already exists for this employee on this date" });
        }
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * POST /api/v1/wfh-od-request/admin-create-range
 * Admin / HR marks WFH or OD for an employee across a date range (auto-approved, web only).
 * Body: { employeeID, startDate, endDate, requestType, reason, clientLocation }
 * Creates one document per day; duplicate dates are silently skipped.
 */
export const HandleAdminCreateWFHODRange = async (req, res) => {
    try {
        const { employeeID, startDate, endDate, requestType, reason, clientLocation } = req.body;

        if (!employeeID || !startDate || !endDate || !requestType || !reason?.trim()) {
            return res.status(400).json({ success: false, message: "Employee, startDate, endDate, type, and reason are required" });
        }

        if (!['WFH', 'OD'].includes(requestType)) {
            return res.status(400).json({ success: false, message: "Request type must be WFH or OD" });
        }

        if (requestType === 'OD' && !clientLocation?.trim()) {
            return res.status(400).json({ success: false, message: "Client location is required for On-Duty requests" });
        }

        const employee = await Employee.findById(employeeID).select("organizationID firstname lastname empCode status");
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });
        if (employee.status !== 'Active') return res.status(400).json({ success: false, message: "Employee is not active" });

        if (req.Role !== 'Admin') {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
            if (!allowedOrgIDs.includes(employee.organizationID.toString())) {
                return res.status(403).json({ success: false, message: "Not authorized for this employee's organization" });
            }
        }

        // WorkingHours.attendanceApprovalType 'Manager-Only' — see the identical guard in
        // HandleAdminCreateWFHOD above.
        if (req.HRid) {
            const whConfig = await WorkingHours.getActiveConfig(employee.organizationID);
            if (whConfig?.attendanceApprovalType === 'Manager-Only') {
                return res.status(403).json({
                    success: false,
                    message: "This organization is set to Manager-Only attendance approval — only the employee's reporting manager can mark WFH/OD for them."
                });
            }
        }

        const start = new Date(startDate);
        start.setUTCHours(0, 0, 0, 0);
        const end = new Date(endDate);
        end.setUTCHours(0, 0, 0, 0);

        if (start > end) {
            return res.status(400).json({ success: false, message: "startDate must be on or before endDate" });
        }

        const actorId = req.AdminId || req.HRid;
        const actorType = req.AdminId ? 'Admin' : 'HumanResources';
        // req.user is never set by VerifyHRorAdminToken — see the identical note in
        // HandleUpdateWFHODStatus. This route is Admin/HR-Admin only, never Manager. Look up
        // the real person's name in both cases, not a generic "System Admin"/"HR" label.
        let actorName = req.AdminId ? 'System Admin' : 'HR';
        if (req.AdminId) {
            const admin = await Admin.findById(req.AdminId).select("firstname lastname");
            if (admin) actorName = `${admin.firstname} ${admin.lastname || ""}`.trim();
        } else if (req.HRid) {
            const hr = await HumanResources.findById(req.HRid).select("firstname lastname");
            if (hr) actorName = `${hr.firstname} ${hr.lastname || ""}`.trim();
        }

        const groupId = randomUUID();
        const docs = [];
        const cursor = new Date(start);
        while (cursor <= end) {
            docs.push({
                employee: employeeID,
                date: new Date(cursor),
                requestType,
                reason: reason.trim(),
                clientLocation: clientLocation?.trim() || "",
                organizationID: employee.organizationID,
                status: 'Approved',
                approvedBy: actorId,
                approvedByType: actorType,
                approvedByName: actorName,
                approvedAt: new Date(),
                remark: `${requestType} marked directly by ${actorType}`,
                groupId
            });
            cursor.setDate(cursor.getDate() + 1);
        }

        let inserted = [];
        let skipped = 0;
        try {
            inserted = await WFHODRequest.insertMany(docs, { ordered: false });
        } catch (bulkErr) {
            if (bulkErr.name === 'MongoBulkWriteError') {
                inserted = bulkErr.insertedDocs || [];
                skipped = bulkErr.writeErrors?.length || 0;
            } else {
                throw bulkErr;
            }
        }

        if (inserted.length === 0) {
            return res.status(400).json({ success: false, message: "All dates in the selected range already have a WFH/OD request for this employee" });
        }

        // Upsert attendance override for each inserted day
        await Promise.all(inserted.map(r =>
            Attendance.findOneAndUpdate(
                { employee: employeeID, date: r.date },
                {
                    $set: {
                        overrideStatus: requestType,
                        'overrideDetails.reason': `${requestType} marked by ${actorName}: ${reason.trim()}`,
                        'overrideDetails.markedBy': actorName,
                        'overrideDetails.markedByID': actorId,
                        'overrideDetails.markedAt': new Date(),
                        'overrideDetails.linkedWFHODRequestID': r._id,
                        organizationID: employee.organizationID
                    }
                },
                { upsert: true, new: true, setDefaultsOnInsert: true }
            )
        ));

        logAction(req, "ADMIN_CREATE_RANGE", "WFHODRequest", null, "WFHODRequest", {}, { count: inserted.length, groupId },
            `${requestType} range marked by ${actorType} for ${employee.firstname} ${employee.lastname} (${employee.empCode}): ${inserted.length} days, ${skipped} skipped`
        );

        const skippedMsg = skipped > 0 ? ` (${skipped} date${skipped > 1 ? 's' : ''} already existed and were skipped)` : '';
        return res.status(201).json({
            success: true,
            message: `${requestType} marked for ${employee.firstname} ${employee.lastname} — ${inserted.length} day${inserted.length > 1 ? 's' : ''}${skippedMsg}`,
            data: inserted
        });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(400).json({ success: false, message: "A WFH/OD request already exists for this employee on this date" });
        }
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * DELETE /api/v1/wfh-od-request/my/:id
 * Employee cancels/deletes their own pending request.
 */
export const HandleDeleteMyWFHODRequest = async (req, res) => {
    try {
        const { id } = req.params;
        const employeeId = req.EMid || req.userId;

        const request = await WFHODRequest.findOne({ _id: id, employee: employeeId });
        if (!request) {
            return res.status(404).json({ success: false, message: "Request not found" });
        }

        if (request.status !== 'Pending') {
            return res.status(400).json({ success: false, message: "Only pending requests can be cancelled" });
        }

        await WFHODRequest.findByIdAndDelete(id);

        return res.status(200).json({ success: true, message: "Request cancelled successfully" });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};
