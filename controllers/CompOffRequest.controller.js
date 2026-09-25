import { CompOffRequest } from "../models/CompOffRequest.model.js";
import { Employee } from "../models/Employee.model.js";
import { HumanResources } from "../models/HR.model.js";
import { Admin } from "../models/Admin.model.js";
import { WorkingHours } from "../models/WorkingHours.model.js";
import { Attendance } from "../models/Attendance.model.js";
import { buildHolidayIndex } from "../utils/holidayResolver.js";
import { fetchDescendantOrganizationIds } from "../utils/hierarchy.js";
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js";
import { isFullWeeklyOffForEmployee } from "../utils/weeklyOffs.js";
import { logAction } from "../utils/logger.js";

/**
 * Get all Comp-Off requests for an organization (with hierarchy support)
 */
export const HandleAllCompOffRequests = async (req, res) => {
    try {
        const managerId = req.EMid || req.userId;
        let query;
        let primarySubIds = null;
        if (req.Role === "Admin") {
            query = {};
        } else if (req.Role === "Manager") {
            // Subordinate match authorises visibility regardless of org. Include matrix subs
            // for visibility; caller can filter by `isMatrixOnly` if needed.
            const subs = await Employee.find({
                $or: [{ reportingManagerIDs: managerId }, { matrixManagerIDs: managerId }]
            }).select("_id reportingManagerIDs");
            const mgrStr = managerId?.toString();
            primarySubIds = new Set(subs
                .filter(s => (s.reportingManagerIDs || []).some(id => id.toString() === mgrStr))
                .map(s => s._id.toString()));
            query = { employee: { $in: subs.map(s => s._id) } };
        } else {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            query = { organizationID: { $in: [...(await resolveScopedOrgIds(req))] } };
        }

        // Optional narrowing filters — mirrors HandleGetAllWFHODRequests so callers (e.g. the
        // Attendance Calendar overlay) can scope this to one employee/month instead of the
        // whole org's history.
        const { status, employeeID, startDate, endDate } = req.query;
        if (status && status !== 'All') query.status = status;
        if (employeeID) {
            // Manager's query.employee is already restricted to their subordinate set above —
            // intersect instead of overwriting it, so this filter can't be used to read an
            // arbitrary employee's requests outside their team.
            if (req.Role === "Manager") {
                const subIds = new Set(query.employee.$in.map(id => id.toString()));
                query.employee = subIds.has(String(employeeID)) ? employeeID : { $in: [] };
            } else {
                query.employee = employeeID;
            }
        }
        if (startDate || endDate) {
            query.workedDate = {};
            if (startDate) query.workedDate.$gte = new Date(startDate);
            if (endDate) {
                const end = new Date(endDate);
                end.setUTCHours(23, 59, 59, 999);
                query.workedDate.$lte = end;
            }
        }

        const requests = await CompOffRequest.find(query)
            .populate("employee", "firstname lastname empCode email organizationID")
            .populate("organizationID", "name")
            .sort({ createdAt: -1 })
            .lean();

        const data = primarySubIds
            ? requests.map(r => ({ ...r, isMatrixOnly: !primarySubIds.has(r.employee?._id?.toString()) }))
            : requests;

        return res.status(200).json({ success: true, data });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * Handle Approve/Reject Comp-Off Request.
 * On approval: sets expiryDate = workedDate + compOffValidityDays from org WorkingHours config.
 */
export const HandleUpdateCompOffStatus = async (req, res) => {
    try {
        const { requestId, status, remark } = req.body;

        if (!requestId || !status) {
            return res.status(400).json({ success: false, message: "Request ID and status are required" });
        }

        if (status === "Rejected" && !remark?.trim()) {
            return res.status(400).json({ success: false, message: "Remark is required for rejection" });
        }

        const request = await CompOffRequest.findById(requestId);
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
        // RegularizationRequest.controller.js / WFHODRequest.controller.js. Admin bypasses; a
        // Manager caller already passed the primary-subordinate check above.
        if (req.HRid) {
            const whConfig = await WorkingHours.getActiveConfig(request.organizationID);
            if (whConfig?.attendanceApprovalType === 'Manager-Only') {
                return res.status(403).json({
                    success: false,
                    message: "This organization is set to Manager-Only attendance approval — only the employee's reporting manager can action this request."
                });
            }
        }

        if (request.status !== "Pending") {
            return res.status(400).json({ success: false, message: `Request is already ${request.status}` });
        }

        request.status = status;
        request.remark = remark || "";
        request.approvedBy = req.HRid || req.AdminId || req.EMid || req.userId;

        if (req.Role === "Admin") {
            request.approvedByType = "Admin";
            request.approvedByName = "System Admin";
            const admin = await Admin.findById(req.AdminId).select("firstname lastname");
            if (admin) request.approvedByName = `${admin.firstname} ${admin.lastname || ""}`.trim();
        } else if (req.Role === "HR-HR" || req.Role === "HR-Admin" || req.Role === "HR-Manager") {
            request.approvedByType = "HumanResources";
            const hr = await HumanResources.findById(req.HRid || req.userId).select("firstname lastname");
            if (hr) request.approvedByName = `${hr.firstname} ${hr.lastname || ""}`.trim();
        } else {
            // Manager (employee with Manager role)
            request.approvedByType = "Employee";
            const mgr = await Employee.findById(req.EMid || req.userId).select("firstname lastname");
            if (mgr) request.approvedByName = `${mgr.firstname} ${mgr.lastname || ""}`.trim();
        }

        if (status === "Approved") {
            // Compute expiry date from org WorkingHours config (model default 90 days)
            const workingHours = await WorkingHours.getActiveConfig(request.organizationID);
            const validityDays = workingHours?.compOffValidityDays ?? 90;

            const expiryDate = new Date(request.workedDate);
            expiryDate.setDate(expiryDate.getDate() + validityDays);
            request.expiryDate = expiryDate;
            request.isExpired = false;

            // Org policy controls what compensation the worker receives:
            //  - "Pay"     → extra salary at payroll time, no balance credit
            //  - "Comp-Off"→ balance credit (the case this approval flow exists for)
            //  - "None"    → policy says "don't compensate", but if HR/Manager
            //                is explicitly approving the request anyway, treat
            //                that as an override and credit the balance. Otherwise
            //                an approved request silently does nothing — the
            //                exact symptom of bug #9.
            const policy = request.dayType === 'Weekly-Off'
                ? (workingHours?.weeklyOffWorkPolicy ?? 'Comp-Off')
                : (workingHours?.holidayWorkPolicy ?? 'Comp-Off');

            request.policyApplied = policy;
            await request.save();

            if (policy !== 'Pay') {
                // Credit the employee's comp-off balance (covers Comp-Off and the
                // override-on-approval case for None).
                await Employee.findByIdAndUpdate(request.employee, {
                    $inc: { compOffBalance: request.compOffDays }
                });
            }
            // "Pay" policy is handled at payroll time via compOffDays * multiplier

            // Mark the worked date in attendance calendar as "CW" (Comp-Off Worked)
            const workedDateOnly = new Date(request.workedDate);
            workedDateOnly.setUTCHours(0, 0, 0, 0);
            await Attendance.findOneAndUpdate(
                { employee: request.employee, date: workedDateOnly },
                {
                    $setOnInsert: {
                        employee: request.employee,
                        organizationID: request.organizationID,
                        date: workedDateOnly,
                        status: 'Present',
                    },
                    $set: {
                        overrideStatus: 'CW',
                        'overrideDetails.reason': 'Comp-Off worked day',
                        'overrideDetails.markedBy': req.Role,
                        'overrideDetails.markedByID': req.HRid || req.AdminId || req.EMid || req.userId,
                        'overrideDetails.markedAt': new Date(),
                    }
                },
                { upsert: true }
            );
        } else {
            await request.save();
        }

        logAction(req, status === "Approved" ? "APPROVE" : "REJECT", "CompOffRequest", requestId, "CompOffRequest",
            { status: "Pending" },
            { status, remark: remark || "", expiryDate: request.expiryDate },
            `Comp-Off Request ${status} for employee ${request.employee}`
        );

        return res.status(200).json({
            success: true,
            message: `Comp-Off Request ${status} successfully`,
            data: request
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * Handle manual creation of Comp-Off request (e.g. for missed tracking)
 */
export const HandleCreateCompOffRequest = async (req, res) => {
    try {
        const { employeeId, workedDate, dayType, compOffDays, remark } = req.body;

        if (!employeeId || !workedDate || !dayType) {
            return res.status(400).json({ success: false, message: "Employee, worked date, and day type are required" });
        }

        const employee = await Employee.findById(employeeId);
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });

        if (req.Role === "Manager") {
            // Manager may only create comp-off entries for primary subordinates; matrix is read-only.
            const managerId = req.EMid || req.userId;
            const isPrimary = await Employee.exists({ _id: employeeId, reportingManagerIDs: managerId });
            if (!isPrimary) {
                return res.status(403).json({ success: false, message: "You can only create comp-off requests for your primary subordinates." });
            }
        } else if (req.Role !== "Admin") {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
            if (!allowedOrgIDs.some(id => id.toString() === employee.organizationID.toString())) {
                return res.status(403).json({ success: false, message: "Unauthorized access to this employee" });
            }
        }

        const request = await CompOffRequest.create({
            employee: employeeId,
            workedDate,
            dayType,
            compOffDays: compOffDays || 1.0,
            remark: remark || "Manual Request",
            organizationID: employee.organizationID,
            status: "Pending"
        });

        logAction(req, "CREATE", "CompOffRequest", request._id, "CompOffRequest", {}, request.toObject(),
            `Manual Comp-Off Request created for employee ${employeeId} on ${workedDate}`
        );

        return res.status(200).json({ success: true, message: "Comp-Off Request created", data: request });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(400).json({ success: false, message: "A request already exists for this date and employee" });
        }
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * PUT /api/v1/comp-off-request/:id
 * Edit a Pending comp-off request's details (worked date, day type, days, remark).
 * Only Pending requests can be edited — once Approved/Rejected the balance/attendance
 * effects are already settled, so editing afterward would desync them.
 */
export const HandleUpdateCompOffRequestDetails = async (req, res) => {
    try {
        const { id } = req.params;
        const { workedDate, dayType, compOffDays, remark } = req.body;

        const request = await CompOffRequest.findById(id);
        if (!request) return res.status(404).json({ success: false, message: "Request not found" });

        if (request.status !== "Pending") {
            return res.status(400).json({ success: false, message: `Cannot edit a ${request.status} request` });
        }

        if (req.Role === "Manager") {
            const managerId = req.EMid || req.userId;
            const isPrimary = await Employee.exists({ _id: request.employee, reportingManagerIDs: managerId });
            if (!isPrimary) {
                return res.status(403).json({ success: false, message: "You can only edit comp-off requests for your primary subordinates." });
            }
        } else if (req.Role !== "Admin") {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
            if (!allowedOrgIDs.some(id => id.toString() === request.organizationID.toString())) {
                return res.status(403).json({ success: false, message: "Unauthorized access to this request" });
            }
        }

        const previous = { workedDate: request.workedDate, dayType: request.dayType, compOffDays: request.compOffDays, remark: request.remark };

        if (workedDate !== undefined) request.workedDate = workedDate;
        if (dayType !== undefined) request.dayType = dayType;
        if (compOffDays !== undefined) request.compOffDays = compOffDays;
        if (remark !== undefined) request.remark = remark;

        await request.save();

        logAction(req, "UPDATE", "CompOffRequest", request._id, "CompOffRequest", previous, request.toObject(),
            `Comp-Off Request details edited for employee ${request.employee}`
        );

        return res.status(200).json({ success: true, message: "Comp-Off request updated", data: request });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(400).json({ success: false, message: "A request already exists for this date and employee" });
        }
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * GET /api/v1/comp-off-request/my-requests
 * Employee gets their own comp-off requests
 */
export const HandleEmployeeGetMyCompOffRequests = async (req, res) => {
    try {
        const employeeId = req.EMid || req.userId;
        const requests = await CompOffRequest.find({ employee: employeeId })
            .sort({ createdAt: -1 });
        return res.status(200).json({ success: true, data: requests });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * POST /api/v1/comp-off-request/employee-submit
 * Employee self-submits a comp-off request for a holiday/weekly-off day they worked
 */
export const HandleEmployeeCreateCompOffRequest = async (req, res) => {
    try {
        const employeeId = req.EMid || req.userId;
        const { workedDate, dayType, remark } = req.body;

        if (!workedDate || !dayType) {
            return res.status(400).json({ success: false, message: "Worked date and day type are required" });
        }

        if (!['Weekly-Off', 'Holiday'].includes(dayType)) {
            return res.status(400).json({ success: false, message: "Day type must be Weekly-Off or Holiday" });
        }

        const employee = await Employee.findById(employeeId);
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });

        // Check org policy and credit mode. Defaults match the approval handler
        // so a missing WHC field doesn't silently downgrade to "None" here while
        // upgrading to "Comp-Off" on approval (that mismatch was part of bug #9).
        const workingHours = await WorkingHours.getActiveConfig(employee.organizationID);
        const creditMode = workingHours?.compOffApprovalMode ?? 'Approval'; // 'Auto' | 'Approval'
        const policy = dayType === 'Weekly-Off'
            ? (workingHours?.weeklyOffWorkPolicy ?? 'Comp-Off')
            : (workingHours?.holidayWorkPolicy ?? 'Comp-Off');

        const isAuto = creditMode === 'Auto' && policy === 'Comp-Off';
        const validityDays = workingHours?.compOffValidityDays ?? 90;
        const expiryDate = new Date(workedDate);
        expiryDate.setDate(expiryDate.getDate() + validityDays);

        const request = await CompOffRequest.create({
            employee: employeeId,
            workedDate,
            dayType,
            compOffDays: 1.0,
            remark: remark || "",
            organizationID: employee.organizationID,
            status: isAuto ? "Approved" : "Pending",
            policyApplied: policy,
            autoApproved: isAuto,
            ...(isAuto && {
                expiryDate,
                isExpired: false,
                approvedByType: "Employee",
                approvedByName: "Auto-Approved"
            })
        });

        if (isAuto) {
            // Credit balance immediately using the request's recorded compOffDays
            // (matches the model default but stays in sync if a future caller
            // overrides the value — never assume 1.0).
            await Employee.findByIdAndUpdate(employeeId, {
                $inc: { compOffBalance: request.compOffDays }
            });
            // Mark attendance as CO
            const workedDateOnly = new Date(workedDate);
            workedDateOnly.setUTCHours(0, 0, 0, 0);
            await Attendance.findOneAndUpdate(
                { employee: employeeId, date: workedDateOnly },
                {
                    $setOnInsert: {
                        employee: employeeId,
                        organizationID: employee.organizationID,
                        date: workedDateOnly,
                        status: 'Present',
                    },
                    $set: {
                        overrideStatus: 'CW',
                        'overrideDetails.reason': 'Comp-Off worked day (auto-approved)',
                        'overrideDetails.markedBy': 'Employee',
                        'overrideDetails.markedByID': employeeId,
                        'overrideDetails.markedAt': new Date(),
                    }
                },
                { upsert: true }
            );
        }

        logAction(req, "CREATE", "CompOffRequest", request._id, "CompOffRequest", {}, request.toObject(),
            `Employee self-submitted Comp-Off Request for ${workedDate}${isAuto ? " (auto-approved)" : ""}`
        );

        // Notify managers — primary are approvers; matrix gets FYI.
        if (!isAuto) {
            try {
                const { default: NotificationService } = await import("../utils/NotificationService.js");
                const empName = `${employee.firstname} ${employee.lastname || ""}`.trim();
                const primaryIds = (employee.reportingManagerIDs || []).map(id => id.toString());
                const matrixIds = (employee.matrixManagerIDs || []).map(id => id.toString()).filter(id => !primaryIds.includes(id));
                const dayLabel = new Date(workedDate).toLocaleDateString('en-IN');
                if (primaryIds.length > 0) {
                    await NotificationService.emit({
                        type: "compOffApplied", orgID: employee.organizationID,
                        title: "Comp-Off Request",
                        body: `${empName} requested Comp-Off for ${dayLabel} (${dayType}).`,
                        recipients: primaryIds.map(id => ({ user: id })),
                        link: "/comp-off-requests", relatedModel: "CompOffRequest", relatedId: request._id,
                    });
                }
                if (matrixIds.length > 0) {
                    await NotificationService.emit({
                        type: "compOffApplied", orgID: employee.organizationID,
                        title: "Comp-Off Request (FYI)",
                        body: `${empName} (matrix report) requested Comp-Off for ${dayLabel}. Primary manager will approve.`,
                        recipients: matrixIds.map(id => ({ user: id })),
                        link: "/comp-off-requests", relatedModel: "CompOffRequest", relatedId: request._id,
                    });
                }
            } catch (_) { /* non-fatal */ }
        }

        return res.status(200).json({
            success: true,
            message: isAuto ? "Comp-Off request auto-approved and balance credited" : "Comp-Off request submitted successfully",
            data: request
        });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(400).json({ success: false, message: "A request already exists for this date" });
        }
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * PATCH /api/v1/comp-off-request/cancel/:id
 * Employee cancels their own pending request
 */
export const HandleEmployeeCancelCompOffRequest = async (req, res) => {
    try {
        const employeeId = req.EMid || req.userId;
        const request = await CompOffRequest.findById(req.params.id);
        if (!request) return res.status(404).json({ success: false, message: "Request not found" });

        if (request.employee.toString() !== employeeId.toString()) {
            return res.status(403).json({ success: false, message: "Unauthorized" });
        }

        // Allow cancellation if Pending, or if Approved but auto-approved (no HR touched it yet)
        const canCancel = request.status === "Pending" || (request.status === "Approved" && request.autoApproved);
        if (!canCancel) {
            return res.status(400).json({ success: false, message: `Cannot cancel a ${request.status} request that was manually approved` });
        }

        const previousStatus = request.status;
        request.status = "Rejected";
        request.remark = "Cancelled by employee";
        await request.save();

        // If the request was auto-approved, its balance was already credited — restore it
        if (previousStatus === "Approved" && request.autoApproved && request.policyApplied === 'Comp-Off') {
            await Employee.findByIdAndUpdate(request.employee, {
                $inc: { compOffBalance: -request.compOffDays }
            });
            // Clear the attendance CW override for that date
            const workedDateOnly = new Date(request.workedDate);
            workedDateOnly.setUTCHours(0, 0, 0, 0);
            await Attendance.updateOne(
                { employee: request.employee, date: workedDateOnly, overrideStatus: 'CW' },
                {
                    $set: {
                        overrideStatus: null,
                        'overrideDetails.reason': null,
                        'overrideDetails.markedBy': null,
                        'overrideDetails.markedAt': null
                    }
                }
            );
        }

        logAction(req, "UPDATE", "CompOffRequest", request._id, "CompOffRequest",
            { status: previousStatus }, { status: "Rejected" },
            `Employee cancelled their comp-off request${previousStatus === "Approved" ? " (auto-approved, balance restored)" : ""}`
        );

        return res.status(200).json({ success: true, message: "Request cancelled", data: request });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * POST /api/v1/comp-off-request/process-expiry
 * HR/Admin manually triggers (or a scheduler calls) this to lapse expired comp-off entries.
 * Finds all approved, non-expired requests whose expiryDate has passed,
 * deducts the balance from the employee, and marks the entry as expired.
 */
export const HandleProcessCompOffExpiry = async (req, res) => {
    try {
        const today = new Date();
        today.setHours(0, 0, 0, 0); // local business "today" — comparison only, not a stored/keyed date

        // Find all approved entries that have expired but haven't been processed yet.
        // Admin (system-wide maintenance) sees every tenant; HR is confined to their own
        // org tree + explicit scope grant — this endpoint used to lapse balances for
        // EVERY tenant regardless of who triggered it.
        const query = {
            status: "Approved",
            isExpired: false,
            expiryDate: { $lte: today }
        };
        if (!req.AdminId) {
            query.organizationID = { $in: [...(await resolveScopedOrgIds(req))] };
        }
        const expiredRequests = await CompOffRequest.find(query).populate("employee", "firstname lastname empCode compOffBalance organizationID");

        if (expiredRequests.length === 0) {
            return res.status(200).json({ success: true, message: "No expired comp-off entries found", data: [] });
        }

        const processed = [];

        for (const request of expiredRequests) {
            const employee = request.employee;
            if (!employee) continue;

            const daysToLapse = request.compOffDays;
            const currentBalance = employee.compOffBalance || 0;
            const deductAmount = Math.min(daysToLapse, currentBalance);

            // Deduct from comp-off balance (cannot go below 0)
            await Employee.findByIdAndUpdate(employee._id, {
                $inc: { compOffBalance: -deductAmount }
            });

            request.isExpired = true;
            await request.save();

            processed.push({
                requestId: request._id,
                employeeId: employee._id,
                empCode: employee.empCode,
                name: `${employee.firstname} ${employee.lastname || ""}`.trim(),
                workedDate: request.workedDate,
                daysLapsed: deductAmount
            });
        }

        logAction(req, "UPDATE", "CompOffRequest", null, "CompOffRequest", {},
            { expiredCount: processed.length },
            `Comp-Off expiry processed: ${processed.length} entr${processed.length === 1 ? 'y' : 'ies'} lapsed`
        );

        return res.status(200).json({
            success: true,
            message: `Processed ${processed.length} expired comp-off entr${processed.length === 1 ? 'y' : 'ies'}`,
            data: processed
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * POST /api/v1/comp-off-request/scan-attendance
 * HR/Admin scans attendance records in a date range to auto-create CompOffRequests
 * for employees who were present on holidays or weekly-offs but have no existing request.
 *
 * Behaviour is controlled by WorkingHours.compOffAutoCreationMode:
 *   - 'Auto'   → request created with status=Approved, balance credited immediately
 *   - 'Manual' → request created with status=Pending, awaits HR approval
 *
 * Body: { startDate, endDate, organizationID? }
 */
export const HandleScanAttendanceForCompOff = async (req, res) => {
    try {
        const { startDate, endDate } = req.body;
        if (!startDate || !endDate) {
            return res.status(400).json({ success: false, message: "startDate and endDate are required" });
        }

        const orgID = req.body.organizationID || req.ORGID;
        if (!orgID) {
            return res.status(400).json({ success: false, message: "Organization ID is required" });
        }

        // Validate org access: non-Admin cannot scan orgs outside their hierarchy
        if (req.Role !== 'Admin' && req.body.organizationID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const callerAllowed = [...(await resolveScopedOrgIds(req))];
            if (!callerAllowed.includes(orgID.toString())) {
                return res.status(403).json({ success: false, message: "Unauthorized: Organization not in your hierarchy" });
            }
        }

        const start = new Date(startDate);
        start.setUTCHours(0, 0, 0, 0);
        const end = new Date(endDate);
        end.setUTCHours(23, 59, 59, 999);

        // Load org config
        const workingHours = await WorkingHours.getActiveConfig(orgID);
        // Auto-scan is the conservative path — it CREATES requests automatically,
        // so we default policy to 'None' (don't auto-create unless org explicitly
        // opted in). Different from approval flow, which credits on explicit action.
        const creationMode        = workingHours?.compOffAutoCreationMode ?? 'Manual';
        const weeklyOffWorkPolicy = workingHours?.weeklyOffWorkPolicy     ?? 'None';
        const holidayWorkPolicy   = workingHours?.holidayWorkPolicy       ?? 'None';
        const validityDays        = workingHours?.compOffValidityDays     ?? 90;

        // Fetch attendance records in range (Present days with actual logs)
        const descendants = await fetchDescendantOrganizationIds(orgID);
        const allowedOrgIDs = [orgID, ...descendants];

        const attendanceRecords = await Attendance.find({
            organizationID: { $in: allowedOrgIDs },
            date: { $gte: start, $lte: end },
            $or: [
                { 'logs.0': { $exists: true } },           // has at least one check-in log
                { overrideStatus: { $in: ['Present', 'CW'] } }  // or manually marked present/CW
            ]
        }).select("employee date organizationID overrideStatus logs").lean();

        // Pre-fetch all unique employees in one query (avoid N+1)
        const uniqueEmpIds = [...new Set(attendanceRecords.map(r => r.employee.toString()))];
        const employeeList = await Employee.find({ _id: { $in: uniqueEmpIds } })
            .select("weeklyOffs weeklyOffVersions organizationID department designation workLocation").lean();
        const employeeMap = new Map(employeeList.map(e => [e._id.toString(), e]));

        // Per-EMPLOYEE holiday resolution — the scan spans org + descendants, and a
        // descendant employee on their own department calendar must be checked
        // against THAT calendar, not a single org's list.
        const holidayIndex = await buildHolidayIndex(employeeList, start, end);

        // Pre-fetch all existing CompOffRequests for these employees in the date range (avoid N+1)
        const existingRequests = await CompOffRequest.find({
            employee: { $in: uniqueEmpIds },
            workedDate: { $gte: start, $lte: end }
        }).select("employee workedDate").lean();
        const existingSet = new Set(
            existingRequests.map(r => {
                const d = new Date(r.workedDate); d.setUTCHours(0, 0, 0, 0);
                return `${r.employee}_${d.getTime()}`;
            })
        );

        const created = [];
        const skipped = [];

        for (const record of attendanceRecords) {
            const dateOnly = new Date(record.date);
            dateOnly.setUTCHours(0, 0, 0, 0);
            const dateTs = dateOnly.getTime();

            // Determine if this is a holiday or weekly-off
            let dayType = null;
            if (holidayIndex.holidayOn(record.employee, dateOnly)) {
                dayType = 'Holiday';
            } else {
                // Check employee-level weekly-offs (effective-dated), fall back to org
                const employee = employeeMap.get(record.employee.toString());
                if (isFullWeeklyOffForEmployee(dateOnly, employee, workingHours)) {
                    dayType = 'Weekly-Off';
                }
            }

            if (!dayType) continue; // regular workday — not eligible for comp-off via scan

            // Check org policy for this day type
            const policy = dayType === 'Holiday' ? holidayWorkPolicy : weeklyOffWorkPolicy;
            if (policy === 'None') continue;

            // Skip if a CompOffRequest already exists for this employee+date
            if (existingSet.has(`${record.employee}_${dateTs}`)) {
                skipped.push({ employeeId: record.employee, date: dateOnly, reason: 'Request already exists' });
                continue;
            }

            const isAuto = creationMode === 'Auto' && policy === 'Comp-Off';
            const expiryDate = new Date(dateOnly);
            expiryDate.setDate(expiryDate.getDate() + validityDays);

            const newRequest = await CompOffRequest.create({
                employee: record.employee,
                workedDate: dateOnly,
                dayType,
                compOffDays: 1.0,
                organizationID: record.organizationID || orgID,
                status: isAuto ? 'Approved' : 'Pending',
                policyApplied: policy,
                autoApproved: isAuto,
                remark: 'Auto-created by attendance scan',
                ...(isAuto && {
                    expiryDate,
                    isExpired: false,
                    approvedByType: 'Admin',
                    approvedByName: 'System (Attendance Scan)'
                })
            });

            if (isAuto && policy === 'Comp-Off') {
                await Employee.findByIdAndUpdate(record.employee, {
                    $inc: { compOffBalance: 1.0 }
                });
                // Mark attendance as CW if not already
                await Attendance.updateOne(
                    { _id: record._id, overrideStatus: { $ne: 'CW' } },
                    {
                        $set: {
                            overrideStatus: 'CW',
                            'overrideDetails.reason': 'Comp-Off worked day (attendance scan)',
                            'overrideDetails.markedBy': 'System',
                            'overrideDetails.markedAt': new Date()
                        }
                    }
                );
            }

            created.push({
                requestId: newRequest._id,
                employeeId: record.employee,
                date: dateOnly,
                dayType,
                status: newRequest.status
            });
        }

        logAction(req, "CREATE", "CompOffRequest", null, "CompOffRequest", {},
            { created: created.length, skipped: skipped.length },
            `Attendance scan: ${created.length} CompOffRequest(s) created, ${skipped.length} skipped`
        );

        return res.status(200).json({
            success: true,
            message: `Scan complete: ${created.length} request(s) created, ${skipped.length} skipped`,
            data: { created, skipped }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * POST /api/v1/comp-off-request/convert-overtime
 * HR/Admin scans attendance in a date range and creates CompOffRequests (dayType='Overtime')
 * for employees whose working hours on a regular day exceed the overtime threshold.
 *
 * Requires WorkingHours.overtimeCompOffEnabled = true.
 * Threshold: overtimeCompOffThresholdHours of OT → overtimeCompOffCreditDays comp-off.
 *
 * Body: { startDate, endDate, organizationID? }
 */
export const HandleConvertOvertimeToCompOff = async (req, res) => {
    try {
        const { startDate, endDate } = req.body;
        if (!startDate || !endDate) {
            return res.status(400).json({ success: false, message: "startDate and endDate are required" });
        }

        const orgID = req.body.organizationID || req.ORGID;
        if (!orgID) {
            return res.status(400).json({ success: false, message: "Organization ID is required" });
        }

        // Validate org access: non-Admin cannot convert OT for orgs outside their hierarchy
        if (req.Role !== 'Admin' && req.body.organizationID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const callerAllowed = [...(await resolveScopedOrgIds(req))];
            if (!callerAllowed.includes(orgID.toString())) {
                return res.status(403).json({ success: false, message: "Unauthorized: Organization not in your hierarchy" });
            }
        }

        const workingHours = await WorkingHours.getActiveConfig(orgID);
        if (!workingHours?.overtimeCompOffEnabled) {
            return res.status(400).json({ success: false, message: "Overtime → Comp-Off conversion is not enabled for this organization" });
        }

        // Numeric fallbacks use ?? so a configured 0 (e.g. "any OT qualifies")
        // isn't silently collapsed back to the default. The fallback constants
        // mirror WorkingHours model defaults for orgs without explicit config.
        const standardHours  = workingHours.standardWorkingHours          ?? 9;
        const thresholdHours = workingHours.overtimeCompOffThresholdHours ?? 2;
        const creditDays     = workingHours.overtimeCompOffCreditDays     ?? 0.5;
        const validityDays   = workingHours.compOffValidityDays           ?? 90;
        const creationMode   = workingHours.compOffAutoCreationMode       ?? 'Manual';

        const start = new Date(startDate);
        start.setUTCHours(0, 0, 0, 0);
        const end = new Date(endDate);
        end.setUTCHours(23, 59, 59, 999);

        const descendants = await fetchDescendantOrganizationIds(orgID);
        const allowedOrgIDs = [orgID, ...descendants];

        // Only attendance records with closed sessions (checkOut recorded) to compute hours
        const attendanceRecords = await Attendance.find({
            organizationID: { $in: allowedOrgIDs },
            date: { $gte: start, $lte: end },
            'logs.0': { $exists: true }
        }).select("employee date organizationID logs").lean();

        // Pre-fetch all unique employees in one query (avoid N+1)
        const uniqueEmpIds = [...new Set(attendanceRecords.map(r => r.employee.toString()))];
        const employeeList = await Employee.find({ _id: { $in: uniqueEmpIds } })
            .select("weeklyOffs weeklyOffVersions organizationID department designation workLocation").lean();
        const employeeMap = new Map(employeeList.map(e => [e._id.toString(), e]));

        // Per-EMPLOYEE holiday resolution — see the identical note in scan-attendance above.
        const holidayIndex = await buildHolidayIndex(employeeList, start, end);

        // Pre-fetch all existing CompOffRequests for these employees in the date range (avoid N+1)
        const existingRequests = await CompOffRequest.find({
            employee: { $in: uniqueEmpIds },
            workedDate: { $gte: start, $lte: end }
        }).select("employee workedDate").lean();
        const existingSet = new Set(
            existingRequests.map(r => {
                const d = new Date(r.workedDate); d.setUTCHours(0, 0, 0, 0);
                return `${r.employee}_${d.getTime()}`;
            })
        );

        const created = [];
        const skipped = [];

        for (const record of attendanceRecords) {
            const dateOnly = new Date(record.date);
            dateOnly.setUTCHours(0, 0, 0, 0);
            const dateTs = dateOnly.getTime();

            // Skip holidays (handled by scan-attendance)
            if (holidayIndex.holidayOn(record.employee, dateOnly)) continue;

            // Skip weekly-offs (also handled by scan-attendance)
            const employee = employeeMap.get(record.employee.toString());
            if (isFullWeeklyOffForEmployee(dateOnly, employee, workingHours)) continue;

            // Compute total working hours from closed log sessions
            let totalMinutes = 0;
            for (const log of record.logs) {
                if (log.checkIn && log.checkOut) {
                    let diff = new Date(log.checkOut) - new Date(log.checkIn);
                    if (diff < 0) diff += 24 * 60 * 60 * 1000; // cross-midnight shift
                    totalMinutes += diff / (1000 * 60);
                }
            }
            const totalHours = totalMinutes / 60;
            const overtimeHours = totalHours - standardHours;

            if (overtimeHours < thresholdHours) {
                skipped.push({ employeeId: record.employee, date: dateOnly, reason: `OT ${overtimeHours.toFixed(2)}h < threshold ${thresholdHours}h` });
                continue;
            }

            // Skip if a CompOffRequest (any type) already exists for this date
            if (existingSet.has(`${record.employee}_${dateTs}`)) {
                skipped.push({ employeeId: record.employee, date: dateOnly, reason: 'Request already exists' });
                continue;
            }

            const isAuto = creationMode === 'Auto';
            const expiryDate = new Date(dateOnly);
            expiryDate.setDate(expiryDate.getDate() + validityDays);

            const newRequest = await CompOffRequest.create({
                employee: record.employee,
                workedDate: dateOnly,
                dayType: 'Overtime',
                compOffDays: creditDays,
                organizationID: record.organizationID || orgID,
                status: isAuto ? 'Approved' : 'Pending',
                policyApplied: 'Comp-Off',
                autoApproved: isAuto,
                remark: `Auto-created: ${overtimeHours.toFixed(2)}h overtime on regular workday`,
                ...(isAuto && {
                    expiryDate,
                    isExpired: false,
                    approvedByType: 'Admin',
                    approvedByName: 'System (OT Conversion)'
                })
            });

            if (isAuto) {
                await Employee.findByIdAndUpdate(record.employee, {
                    $inc: { compOffBalance: creditDays }
                });
            }

            created.push({
                requestId: newRequest._id,
                employeeId: record.employee,
                date: dateOnly,
                overtimeHours: overtimeHours.toFixed(2),
                creditDays,
                status: newRequest.status
            });
        }

        logAction(req, "CREATE", "CompOffRequest", null, "CompOffRequest", {},
            { created: created.length, skipped: skipped.length },
            `OT→CompOff conversion: ${created.length} request(s) created, ${skipped.length} skipped`
        );

        return res.status(200).json({
            success: true,
            message: `Conversion complete: ${created.length} request(s) created, ${skipped.length} skipped`,
            data: { created, skipped }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};
