import { ProfileUpdateRequest } from '../models/ProfileUpdateRequest.model.js';
import { Employee } from '../models/Employee.model.js';
import { logAction } from '../utils/logger.js';
import { resolveScopedOrgIds, guardOrgScope } from '../utils/orgScopeGuard.js';
import { buildPiiEncMirror, buildDependentsPiiEncMirror } from '../utils/piiCrypto.js';

// Fields that employees CANNOT edit
const NON_EDITABLE_FIELDS = new Set([
    'empCode', 'designation', 'department', 'bankAccountNumber', 'ifscCode',
    'password', 'role', 'status', 'organizationID', 'reportingManagerIDs',
    'salary', 'leaverequest', 'leaveBalance', 'attendance', 'notice',
    'generaterequest', 'separationStatus', 'probationStatus', 'joiningDate',
    'isverified', 'verificationtoken', 'verificationtokenexpires',
    'resetpasswordtoken', 'resetpasswordexpires', 'resetPasswordOTP',
    'resetPasswordOTPExpires', 'lastlogin', 'device', 'compOffBalance',
    'deputations', 'currentShiftID', 'salaryOrganizationID',
    // Pay-affecting attendance/payroll applicability. This list is a DENYLIST, so
    // omitting these would let an employee request their own exemption from LOP —
    // full pay regardless of absence — and it would reach HR as an innocuous-looking
    // profile edit. Only HR/Admin may set them, via EMPLOYEE_EDIT.
    'attendanceTracking', 'attendanceExemptionReason', 'payrollApplicable',
    // Separation dates and outcome. `separationStatus` was already denied above, but the
    // DATES were not — and `lastWorkingDay` is what the LWD sweep
    // (services/separationScheduler.js) reads to decide who gets deactivated, so an
    // employee able to request a change to it could push their own exit date back and
    // keep their access. `rehireEligible` and the exit reason are the company's
    // assessment of the employee; they are never the employee's own to revise.
    'lastWorkingDay', 'relievingDate', 'resignationDate',
    'exitReason', 'exitReasonCategory', 'rehireEligible', 'noticePeriodShortfallDays',
    // PII_SECURITY_HARDENING_PLAN.md Workstream A — server-computed ciphertext mirrors.
    // Without this, an employee could submit a change request naming panNumberEnc directly;
    // buildPiiEncMirror() (called on approval) only derives these from the plaintext field in
    // the SAME payload, it never strips a pre-existing one, so an unblocked *Enc key would
    // reach Employee.findByIdAndUpdate verbatim on approval.
    'panNumberEnc', 'aadharNumberEnc', 'bankAccountNumberEnc', 'ifscCodeEnc',
]);

// ─────────────────────────────────────────────
// EMPLOYEE: Submit a profile update request
// ─────────────────────────────────────────────
export const CreateProfileUpdateRequest = async (req, res) => {
    try {
        const employeeID = req.EMid;
        const organizationID = req.ORGID;
        const { changes, reason } = req.body;

        if (!changes || typeof changes !== 'object' || Object.keys(changes).length === 0) {
            return res.status(400).json({ success: false, message: 'No changes provided.' });
        }

        // Strip non-editable fields
        const allowedChanges = {};
        for (const [key, value] of Object.entries(changes)) {
            if (!NON_EDITABLE_FIELDS.has(key)) {
                allowedChanges[key] = value;
            }
        }

        if (Object.keys(allowedChanges).length === 0) {
            return res.status(400).json({ success: false, message: 'None of the submitted fields are editable.' });
        }

        // Check for existing pending request
        const existingPending = await ProfileUpdateRequest.findOne({ employeeID, status: 'Pending' });
        if (existingPending) {
            return res.status(400).json({
                success: false,
                message: 'You already have a pending profile update request. Please wait for it to be processed or cancel it first.'
            });
        }

        // Fetch current employee data to build old/new diff
        const employee = await Employee.findById(employeeID).lean();
        if (!employee) {
            return res.status(404).json({ success: false, message: 'Employee not found.' });
        }

        const changeMap = {};
        for (const [key, newValue] of Object.entries(allowedChanges)) {
            changeMap[key] = {
                oldValue: employee[key] ?? null,
                newValue: newValue,
            };
        }

        // Determine approval routing. Primary manager preferred; if none, fall back to
        // matrix manager so profile-update requests don't silently skip Manager tier.
        // If neither exists, route to HR.
        let approvalTarget = 'HR';
        let assignedApproverID = null;
        let assignedApproverType = null;

        if (employee.reportingManagerIDs && employee.reportingManagerIDs.length > 0) {
            approvalTarget = 'Manager';
            assignedApproverID = employee.reportingManagerIDs[0];
            assignedApproverType = 'Employee';
        } else if (employee.matrixManagerIDs && employee.matrixManagerIDs.length > 0) {
            approvalTarget = 'Manager';
            assignedApproverID = employee.matrixManagerIDs[0];
            assignedApproverType = 'Employee';
        }

        const request = new ProfileUpdateRequest({
            employeeID,
            organizationID,
            changes: changeMap,
            reason: reason || '',
            approvalTarget,
            assignedApproverID,
            assignedApproverType,
        });

        await request.save();

        logAction(req, 'CREATE', 'ProfileUpdate', request._id, 'ProfileUpdateRequest', {}, request.toObject(),
            `Profile update request submitted`);

        // Notify the assigned approver (Manager if routed, else HR team) + matrix FYI
        try {
            const { default: NotificationService } = await import("../utils/NotificationService.js");
            const empName = `${employee.firstname} ${employee.lastname || ""}`.trim();
            const primaryIds = (employee.reportingManagerIDs || []).map(id => id.toString());
            const matrixIds = (employee.matrixManagerIDs || []).map(id => id.toString()).filter(id => !primaryIds.includes(id));
            // Approver notification
            if (assignedApproverID) {
                await NotificationService.emit({
                    type: "profileUpdateSubmitted", orgID: organizationID,
                    title: "Profile Update Request",
                    body: `${empName} requested profile changes for your approval.`,
                    recipients: [{ user: assignedApproverID }],
                    link: "/team-profile-requests", relatedModel: "ProfileUpdateRequest", relatedId: request._id,
                });
            }
            // Matrix FYI (only if assigned approver isn't already the matrix manager)
            const matrixFyi = matrixIds.filter(id => id !== assignedApproverID?.toString());
            if (matrixFyi.length > 0) {
                await NotificationService.emit({
                    type: "profileUpdateSubmitted", orgID: organizationID,
                    title: "Profile Update Request (FYI)",
                    body: `${empName} (matrix report) submitted profile changes.`,
                    recipients: matrixFyi.map(id => ({ user: id })),
                    link: "/team-profile-requests", relatedModel: "ProfileUpdateRequest", relatedId: request._id,
                });
            }
        } catch (_) { /* non-fatal */ }

        res.status(201).json({ success: true, message: 'Profile update request submitted for approval.', data: request });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─────────────────────────────────────────────
// EMPLOYEE: Get own requests
// ─────────────────────────────────────────────
export const GetMyProfileUpdateRequests = async (req, res) => {
    try {
        const employeeID = req.EMid;
        const requests = await ProfileUpdateRequest.find({ employeeID })
            .sort({ createdAt: -1 })
            .lean();
        res.status(200).json({ success: true, data: requests });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─────────────────────────────────────────────
// EMPLOYEE: Cancel own pending request
// ─────────────────────────────────────────────
export const CancelProfileUpdateRequest = async (req, res) => {
    try {
        const { id } = req.params;
        const employeeID = req.EMid;

        const request = await ProfileUpdateRequest.findOne({ _id: id, employeeID });
        if (!request) return res.status(404).json({ success: false, message: 'Request not found.' });
        if (request.status !== 'Pending') {
            return res.status(400).json({ success: false, message: 'Only pending requests can be cancelled.' });
        }

        const prev = { status: request.status, remark: request.remark };
        request.status = 'Rejected';
        request.remark = 'Cancelled by employee';
        await request.save();

        logAction(req, "CANCEL", "ProfileUpdate", request._id, "ProfileUpdateRequest",
            prev, { status: request.status, remark: request.remark },
            `Profile update cancelled by employee`);

        res.status(200).json({ success: true, message: 'Request cancelled.' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─────────────────────────────────────────────
// MANAGER: Get team profile update requests
// ─────────────────────────────────────────────
export const GetTeamProfileUpdateRequests = async (req, res) => {
    try {
        const managerID = req.EMid;
        const { status } = req.query;

        const teamMembers = await Employee.find(
            { $or: [{ reportingManagerIDs: managerID }, { matrixManagerIDs: managerID }] },
            '_id reportingManagerIDs'
        ).lean();
        const mgrStr = managerID?.toString();
        const primarySubIds = new Set(teamMembers
            .filter(m => (m.reportingManagerIDs || []).some(id => id.toString() === mgrStr))
            .map(m => m._id.toString()));
        const teamIDs = teamMembers.map(e => e._id);

        const filter = { employeeID: { $in: teamIDs } };
        if (status && status !== 'All') filter.status = status;

        const docs = await ProfileUpdateRequest.find(filter)
            .populate('employeeID', 'firstname lastname empCode email')
            .populate('approvedBy', 'firstname lastname email')
            // A manager's team can span companies (cross-org reporting), so the org name is
            // not redundant here — the HR/Admin list already populates it.
            .populate('organizationID', 'name')
            .sort({ createdAt: -1 })
            .lean();

        const requests = docs.map(r => ({
            ...r,
            isMatrixOnly: !primarySubIds.has(r.employeeID?._id?.toString())
        }));

        res.status(200).json({ success: true, data: requests });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─────────────────────────────────────────────
// HR / ADMIN: Get all requests for org
// ─────────────────────────────────────────────
export const GetAllProfileUpdateRequests = async (req, res) => {
    try {
        const { status } = req.query;

        // Build allowed org list (mirrors GetAllRegularizationRequests):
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

        const requests = await ProfileUpdateRequest.find(filter)
            .populate('employeeID', 'firstname lastname empCode email')
            .populate('approvedBy', 'firstname lastname email')
            .populate('organizationID', 'name')
            .sort({ createdAt: -1 })
            .lean();

        res.status(200).json({ success: true, data: requests });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─────────────────────────────────────────────
// Shared: Approve or Reject (Manager / HR / Admin)
// ─────────────────────────────────────────────
export const UpdateProfileUpdateStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const { status, remark } = req.body;

        if (!['Approved', 'Rejected'].includes(status)) {
            return res.status(400).json({ success: false, message: 'status must be Approved or Rejected.' });
        }

        const request = await ProfileUpdateRequest.findById(id);
        if (!request) return res.status(404).json({ success: false, message: 'Request not found.' });
        if (request.status !== 'Pending') {
            return res.status(400).json({ success: false, message: 'Only pending requests can be actioned.' });
        }

        // Manager (or permitted-Employee) auth check: must be the assigned approver.
        // Was `if (req.userType === 'Employee' && request.assignedApproverID)` — an
        // Employee-type caller falls through with NO check at all when the request has no
        // assigned approver (routed straight to HR), and there was no branch whatsoever for
        // HR/Admin callers, letting any HR approve/reject any tenant's request and apply its
        // changes directly to the target Employee document.
        if (req.userType === 'Employee') {
            if (!request.assignedApproverID || String(request.assignedApproverID) !== String(req.EMid)) {
                return res.status(403).json({ success: false, message: 'You are not authorized to action this request.' });
            }
        } else {
            if (!(await guardOrgScope(req, res, request.organizationID))) return;
        }

        // Determine approver identity using middleware-set properties
        let approverID = req.userId || req.AdminId || req.HRid || req.EMid;
        let approverType = req.userType === 'Admin' ? 'Admin'
            : req.userType === 'HumanResources' ? 'HumanResources'
            : 'Employee';

        request.status = status;
        request.remark = remark || '';
        request.approvedBy = approverID;
        request.approvedByType = approverType;
        request.approvedAt = new Date();
        await request.save();

        // On approval: apply changes to the Employee document
        if (status === 'Approved') {
            const updateObj = {};
            for (const [key, entry] of request.changes.entries()) {
                updateObj[key] = entry.newValue;
            }

            // Staged migration to field-level encryption (Docs/PII_SECURITY_HARDENING_PLAN.md,
            // Workstream A). Found during a Phase-1 re-audit: panNumber/aadharNumber are NOT on
            // NON_EDITABLE_FIELDS above, so an employee's own self-service change request can
            // reach here — a write chokepoint the original Phase-1 pass missed because it
            // copies fields dynamically from a Map rather than naming them literally.
            Object.assign(updateObj, buildPiiEncMirror(updateObj));
            // Workstream A step 7 — dependents[].aadhaarNumber (a nominee/family member's
            // Aadhaar). `dependents` is not on NON_EDITABLE_FIELDS either, the same hidden
            // chokepoint shape the Phase-1 re-audit found for panNumber/aadharNumber above.
            if (Array.isArray(updateObj.dependents)) updateObj.dependents = buildDependentsPiiEncMirror(updateObj.dependents);

            try {
                await Employee.findByIdAndUpdate(request.employeeID, updateObj, { new: true, runValidators: true });
            } catch (updateErr) {
                // Revert request status if employee update fails (e.g. duplicate key)
                request.status = 'Pending';
                request.remark = '';
                request.approvedBy = null;
                request.approvedByType = null;
                request.approvedAt = null;
                await request.save();
                return res.status(400).json({
                    success: false,
                    message: `Approval failed: ${updateErr.message}`
                });
            }
        }

        logAction(req, status === 'Approved' ? 'APPROVE' : 'REJECT', 'ProfileUpdate', id, 'ProfileUpdateRequest', {}, { status, remark },
            `Profile update request ${status.toLowerCase()}`);

        res.status(200).json({ success: true, message: `Request ${status.toLowerCase()} successfully.`, data: request });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
