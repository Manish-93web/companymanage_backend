import mongoose from "mongoose";
import { CrossOrgApproval } from "../models/CrossOrgApproval.model.js";
import { Employee } from "../models/Employee.model.js";
import { Organization } from "../models/Organization.model.js";
import { fetchAncestorOrganizationIds, fetchDescendantOrganizationIds, resolveInheritedOrgFlag } from "../utils/hierarchy.js";
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js";
import { requiresCrossOrgApproval } from "../utils/reportingManagerValidator.js";
import { notifyCrossOrgApprovalReviewed } from "../utils/crossOrgManagerNotify.js";
import { HumanResources } from "../models/HR.model.js";
import { Admin } from "../models/Admin.model.js";
import { logAction } from "../utils/logger.js";

// GET /cross-org-approval — parent HR lists pending approvals in their scope
export const HandleListCrossOrgApprovals = async (req, res) => {
    try {
        const { status = "Pending" } = req.query;
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(50, parseInt(req.query.limit) || 20);
        const skip = (page - 1) * limit;

        let scopeOrgIds = null;
        if (!req.AdminId && req.ORGID) {
            scopeOrgIds = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md
        }

        const filter = {};
        if (status && status !== "All") filter.status = status;
        if (scopeOrgIds) filter.employeeOrgID = { $in: scopeOrgIds.map(id => new mongoose.Types.ObjectId(id)) };

        // Explicit Organization filter (the employee's org, which is what the queue is about).
        // Rolls down to descendants so picking a group company shows its child companies too,
        // matching every other org-filtered list in the app. Validated against the caller's own
        // scope first — a raw query param must never widen what an HR can see.
        const qOrgID = req.query.organizationID;
        if (qOrgID && qOrgID !== "all") {
            if (!mongoose.Types.ObjectId.isValid(qOrgID)) {
                return res.status(400).json({ success: false, message: "Invalid organizationID" });
            }
            if (scopeOrgIds && !scopeOrgIds.map(String).includes(String(qOrgID))) {
                return res.status(403).json({ success: false, message: "You are not authorized to view approvals for that organization." });
            }
            const descendantIDs = await fetchDescendantOrganizationIds(qOrgID);
            filter.employeeOrgID = { $in: [qOrgID, ...descendantIDs].map(id => new mongoose.Types.ObjectId(id)) };
        }

        // Auto-transition any Pending records past their expireAt to Expired before returning
        await CrossOrgApproval.updateMany(
            { status: "Pending", expireAt: { $lt: new Date() } },
            { $set: { status: "Expired" } }
        );

        const [total, records] = await Promise.all([
            CrossOrgApproval.countDocuments(filter),
            CrossOrgApproval.find(filter)
                .populate("employee", "firstname lastname empCode organizationID")
                .populate("manager", "firstname lastname empCode organizationID role")
                .populate("employeeOrgID", "name")
                .populate("managerOrgID", "name")
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean()
        ]);

        return res.status(200).json({
            success: true,
            data: records,
            pagination: { page, limit, total, pages: Math.ceil(total / limit) }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// PATCH /cross-org-approval/:id — approve or reject
export const HandleReviewCrossOrgApproval = async (req, res) => {
    try {
        const { id } = req.params;
        const { action, remarks } = req.body;

        if (!action || !["approve", "reject"].includes(action)) {
            return res.status(400).json({ success: false, message: "action must be 'approve' or 'reject'" });
        }

        const approval = await CrossOrgApproval.findById(id);
        if (!approval) return res.status(404).json({ success: false, message: "Approval record not found" });
        if (approval.status !== "Pending") {
            return res.status(400).json({ success: false, message: `Already ${approval.status}` });
        }

        // Authorisation: only someone scoped to an ancestor of the employee's org can review.
        if (!req.AdminId) {
            const callerOrgId = req.ORGID?.toString();
            if (!callerOrgId) return res.status(403).json({ success: false, message: "Org context required" });
            const ancestors = await fetchAncestorOrganizationIds(approval.employeeOrgID);
            // Strict ancestor-only: self-org HR cannot approve their own cross-org requests.
            const callerIsAncestor = ancestors.map(String).includes(callerOrgId);
            if (!callerIsAncestor) {
                return res.status(403).json({ success: false, message: "Only a parent-org HR can review cross-org approvals for this employee. Same-org HR cannot self-approve." });
            }
        }

        approval.reviewedBy = req.AdminId || req.HRid || req.EMid;
        approval.reviewedByType = req.AdminId ? "Admin" : "HumanResources";
        approval.reviewedAt = new Date();
        approval.remarks = remarks || "";
        // `reviewedByName` is on the model and was never written, so the inbox could show
        // WHEN a request was decided but never BY WHOM — the one thing an approval audit
        // trail exists to record. Snapshotted like `requestedByName` on the create side.
        const reviewer = req.AdminId
            ? await Admin.findById(req.AdminId).select("firstname lastname").lean()
            : (req.HRid ? await HumanResources.findById(req.HRid).select("firstname lastname").lean() : null);
        approval.reviewedByName = reviewer
            ? `${reviewer.firstname || ""} ${reviewer.lastname || ""}`.trim() || req.Role
            : (req.Role || "");

        if (action === "approve") {
            // Apply the manager link
            const emp = await Employee.findById(approval.employee);
            if (!emp) {
                approval.status = "Rejected";
                approval.remarks = (approval.remarks || "") + " | Auto-rejected: employee missing";
                await approval.save();
                return res.status(400).json({ success: false, message: "Employee no longer exists" });
            }
            // The queue can sit for up to 30 days. Re-check the manager here, not just the
            // employee: an approval written blind would re-link a manager who has since left
            // or been deactivated, which is exactly the orphan state the lifecycle hook in
            // HandleUpdateEmployee spends its time cleaning up.
            const mgr = await Employee.findById(approval.manager).select("firstname lastname status").lean();
            if (!mgr || mgr.status !== "Active") {
                approval.status = "Rejected";
                approval.remarks = `${approval.remarks || ""} | Auto-rejected: manager is no longer active`.trim();
                await approval.save();
                return res.status(400).json({ success: false, message: "The proposed manager is no longer an active employee. Request auto-rejected." });
            }

            if (approval.mode === "primary") {
                const current = (emp.reportingManagerIDs || []).map(String);
                if (approval.action === "replace-all") emp.reportingManagerIDs = [approval.manager];
                else if (!current.includes(approval.manager.toString())) emp.reportingManagerIDs = [...current, approval.manager];
            } else {
                const current = (emp.matrixManagerIDs || []).map(String);
                if (approval.action === "replace-all") emp.matrixManagerIDs = [approval.manager];
                else if (!current.includes(approval.manager.toString())) emp.matrixManagerIDs = [...current, approval.manager];
            }
            await emp.save();
            approval.status = "Approved";

            logAction(req, "CROSS_ORG_MANAGER_APPROVE", "Employee", emp._id, "Employee",
                { priorManagerIDs: approval.priorManagerIDs?.map(String) },
                { mode: approval.mode, manager: approval.manager.toString(), action: approval.action, approvalId: approval._id.toString() },
                `Cross-org manager approval granted by ${req.Role}`);
        } else {
            approval.status = "Rejected";
            logAction(req, "CROSS_ORG_MANAGER_REJECT", "Employee", approval.employee, "Employee", null,
                { mode: approval.mode, manager: approval.manager.toString(), approvalId: approval._id.toString(), remarks: remarks || "" },
                `Cross-org manager approval rejected by ${req.Role}: ${remarks || "no reason"}`);
        }

        await approval.save();

        // Tell the requester (and, on approval, the two people the link now binds) how it went.
        const [empDoc, mgrDoc] = await Promise.all([
            Employee.findById(approval.employee).select("firstname lastname").lean(),
            Employee.findById(approval.manager).select("firstname lastname").lean(),
        ]);
        const fullName = (d) => d ? `${d.firstname || ""} ${d.lastname || ""}`.trim() : "";
        notifyCrossOrgApprovalReviewed({
            orgID: approval.employeeOrgID,
            approved: action === "approve",
            employeeID: approval.employee,
            employeeName: fullName(empDoc),
            managerID: approval.manager,
            managerName: fullName(mgrDoc),
            mode: approval.mode,
            requestedBy: approval.requestedBy,
            remarks: remarks || "",
            approvalID: approval._id,
        }).catch(() => { });

        return res.status(200).json({ success: true, message: `Approval ${action}d`, data: approval });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};
