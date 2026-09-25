import { Reimbursement } from "../models/Reimbursement.model.js";
import { ReimbursementCategory } from "../models/ReimbursementCategory.model.js";
import { Employee } from "../models/Employee.model.js";
import { HumanResources } from "../models/HR.model.js";
import { Admin } from "../models/Admin.model.js";
import { fetchDescendantOrganizationIds } from "../utils/hierarchy.js";
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js";
import { resolveManagedEmployeeIDs, getActiveDelegatorIDs } from "../utils/managerTeamScope.js";
import { guardOrgScope, isOrgInScope } from "../utils/orgScopeGuard.js";
import { logAction } from "../utils/logger.js";

// Caps for the bulk-entry sheet (SalaryBulkWorkspacePage's ReimbursementBulkGrid) — keep in
// sync with that grid's own TITLE_MAX_LENGTH/DESCRIPTION_MAX_LENGTH.
const TITLE_MAX_LENGTH = 100;
const DESCRIPTION_MAX_LENGTH = 500;

// Validates that the supplied category NAME exists (as system default OR for the given org).
// Returns { valid: true, matchedName } on success; { valid: false, message } on failure.
const validateCategory = async (name, organizationID) => {
    if (!name || !name.trim()) return { valid: false, message: "category is required" }
    const trimmed = name.trim()
    const match = await ReimbursementCategory.findOne({
        name: trimmed,
        isActive: true,
        $or: [{ isSystemDefault: true }, { organizationID }]
    }).lean()
    if (!match) {
        return { valid: false, message: `Category "${trimmed}" is not configured for this organization. Ask your admin to add it.` }
    }
    return { valid: true, matchedName: match.name }
}

// ── Helper: resolve approver display name (same pattern as Leave.controller.js) ──
const getApproverDisplayName = async (req) => {
    const approverId = req.HRid || req.AdminId || req.EMid || req.userId;
    let displayName = "";
    try {
        if (req.Role === "Admin") {
            const a = await Admin.findById(approverId).select("firstname lastname").lean();
            if (a) displayName = `${a.firstname || ""} ${a.lastname || ""}`.trim();
        } else if (req.Role && req.Role.startsWith("HR-")) {
            const h = await HumanResources.findById(approverId).select("firstname lastname").lean();
            if (h) displayName = `${h.firstname || ""} ${h.lastname || ""}`.trim();
        } else {
            const e = await Employee.findById(approverId).select("firstname lastname").lean();
            if (e) displayName = `${e.firstname || ""} ${e.lastname || ""}`.trim();
        }
    } catch (_) {}
    return { approverId, displayName };
};

// ── POST /create — Employee creates a reimbursement claim ──
export const HandleCreateReimbursement = async (req, res) => {
    try {
        const employeeId = req.EMid || req.userId;
        const { category, title, amount, description, expenseDate, proofUrls } = req.body;

        if (!category || !title || !amount || !description || !expenseDate) {
            return res.status(400).json({ success: false, message: "category, title, amount, description, and expenseDate are required" });
        }

        const employee = await Employee.findById(employeeId).select("organizationID").lean();
        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" });
        }

        const catCheck = await validateCategory(category, employee.organizationID)
        if (!catCheck.valid) return res.status(400).json({ success: false, message: catCheck.message })

        const reimbursement = await Reimbursement.create({
            employee: employeeId,
            organizationID: employee.organizationID,
            category: catCheck.matchedName,
            title,
            amount,
            description,
            expenseDate,
            proofUrls: proofUrls || [],
            status: 'Draft'
        });

        logAction(req, "CREATE", "Reimbursement", reimbursement._id, "Reimbursement", null, reimbursement.toObject(),
            `Reimbursement draft created: ${catCheck.matchedName} ₹${amount || 0}`);

        return res.status(201).json({ success: true, message: "Reimbursement created", data: reimbursement });
    } catch (err) {
        console.error("[Reimbursement] Create error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── PATCH /update/:id — Employee updates a draft claim ──
export const HandleUpdateReimbursement = async (req, res) => {
    try {
        const employeeId = req.EMid || req.userId;
        const { id } = req.params;
        const { category, title, amount, description, expenseDate, proofUrls } = req.body;

        const reimbursement = await Reimbursement.findById(id);
        if (!reimbursement) {
            return res.status(404).json({ success: false, message: "Reimbursement not found" });
        }
        if (reimbursement.employee.toString() !== employeeId.toString()) {
            return res.status(403).json({ success: false, message: "Not authorized" });
        }
        if (reimbursement.status !== 'Draft') {
            return res.status(400).json({ success: false, message: "Only Draft reimbursements can be updated" });
        }

        const oldSnapshot = reimbursement.toObject();
        if (category !== undefined) {
            const catCheck = await validateCategory(category, reimbursement.organizationID)
            if (!catCheck.valid) return res.status(400).json({ success: false, message: catCheck.message })
            reimbursement.category = catCheck.matchedName;
        }
        if (title !== undefined) reimbursement.title = title;
        if (amount !== undefined) reimbursement.amount = amount;
        if (description !== undefined) reimbursement.description = description;
        if (expenseDate !== undefined) reimbursement.expenseDate = expenseDate;
        if (proofUrls !== undefined) reimbursement.proofUrls = proofUrls;

        await reimbursement.save();

        logAction(req, "UPDATE", "Reimbursement", reimbursement._id, "Reimbursement", oldSnapshot, reimbursement.toObject(),
            `Reimbursement draft updated`);

        return res.status(200).json({ success: true, message: "Reimbursement updated", data: reimbursement });
    } catch (err) {
        console.error("[Reimbursement] Update error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── PATCH /submit/:id — Employee submits for approval ──
export const HandleSubmitReimbursement = async (req, res) => {
    try {
        const employeeId = req.EMid || req.userId;
        const { id } = req.params;

        const reimbursement = await Reimbursement.findById(id);
        if (!reimbursement) {
            return res.status(404).json({ success: false, message: "Reimbursement not found" });
        }
        if (reimbursement.employee.toString() !== employeeId.toString()) {
            return res.status(403).json({ success: false, message: "Not authorized" });
        }
        if (reimbursement.status !== 'Draft') {
            return res.status(400).json({ success: false, message: "Only Draft reimbursements can be submitted" });
        }

        const prevStatus = reimbursement.status;
        reimbursement.status = 'Submitted';
        reimbursement.submittedAt = new Date();
        await reimbursement.save();

        logAction(req, "UPDATE", "Reimbursement", reimbursement._id, "Reimbursement",
            { status: prevStatus }, { status: "Submitted", submittedAt: reimbursement.submittedAt },
            `Reimbursement submitted for approval`);

        // Attempt workflow-based approval — if no active workflow, legacy manager→HR flow continues
        let workflowStarted = false;
        try {
            const { initiateWorkflow } = await import("../utils/workflowEngine.js");
            const emp = await Employee.findById(employeeId).select("organizationID").lean();
            const instance = await initiateWorkflow({
                event: 'EXPENSE_CLAIM',
                orgId: emp?.organizationID,
                targetId: reimbursement._id,
                targetModel: 'Reimbursement',
                requesterId: employeeId,
                requesterModel: 'Employee'
            });
            if (instance) workflowStarted = true;
        } catch (_) { /* non-fatal */ }

        // Notify primary manager(s) as approvers; matrix FYI — only if no workflow took over
        if (!workflowStarted) try {
            const { default: NotificationService } = await import("../utils/NotificationService.js");
            const emp = await Employee.findById(employeeId).select("firstname lastname organizationID reportingManagerIDs matrixManagerIDs").lean();
            if (emp) {
                const empName = `${emp.firstname} ${emp.lastname || ""}`.trim();
                const primaryIds = (emp.reportingManagerIDs || []).map(id => id.toString());
                const matrixIds = (emp.matrixManagerIDs || []).map(id => id.toString()).filter(id => !primaryIds.includes(id));
                const amountLabel = reimbursement.amount ? `₹${reimbursement.amount}` : "";
                if (primaryIds.length > 0) {
                    await NotificationService.emit({
                        type: "reimbursementSubmitted", orgID: emp.organizationID,
                        title: "Reimbursement Submitted",
                        body: `${empName} submitted a reimbursement${amountLabel ? ` (${amountLabel})` : ""}.`,
                        recipients: primaryIds.map(id => ({ user: id })),
                        link: "/team-reimbursements", relatedModel: "Reimbursement", relatedId: reimbursement._id,
                    });
                }
                if (matrixIds.length > 0) {
                    await NotificationService.emit({
                        type: "reimbursementSubmitted", orgID: emp.organizationID,
                        title: "Reimbursement (FYI)",
                        body: `${empName} (matrix report) submitted a reimbursement${amountLabel ? ` (${amountLabel})` : ""}. Primary manager will approve.`,
                        recipients: matrixIds.map(id => ({ user: id })),
                        link: "/team-reimbursements", relatedModel: "Reimbursement", relatedId: reimbursement._id,
                    });
                }
            }
        } catch (_) { /* non-fatal */ }

        return res.status(200).json({ success: true, message: "Reimbursement submitted for approval", data: reimbursement });
    } catch (err) {
        console.error("[Reimbursement] Submit error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── GET /my — Employee lists own claims ──
export const HandleGetMyReimbursements = async (req, res) => {
    try {
        const employeeId = req.EMid || req.userId;
        const { status, category } = req.query;

        const filter = { employee: employeeId };
        if (status) filter.status = status;
        if (category) filter.category = category;

        const reimbursements = await Reimbursement.find(filter).sort({ createdAt: -1 }).lean();
        return res.status(200).json({ success: true, data: reimbursements });
    } catch (err) {
        console.error("[Reimbursement] GetMy error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── DELETE /:id — Employee deletes a draft ──
export const HandleDeleteReimbursement = async (req, res) => {
    try {
        const employeeId = req.EMid || req.userId;
        const { id } = req.params;

        const reimbursement = await Reimbursement.findById(id);
        if (!reimbursement) {
            return res.status(404).json({ success: false, message: "Reimbursement not found" });
        }
        if (reimbursement.employee.toString() !== employeeId.toString()) {
            return res.status(403).json({ success: false, message: "Not authorized" });
        }
        if (reimbursement.status !== 'Draft') {
            return res.status(400).json({ success: false, message: "Only Draft reimbursements can be deleted" });
        }

        const snapshot = reimbursement.toObject();
        await Reimbursement.findByIdAndDelete(id);

        logAction(req, "DELETE", "Reimbursement", id, "Reimbursement", snapshot, null,
            `Reimbursement draft deleted`);

        return res.status(200).json({ success: true, message: "Reimbursement deleted" });
    } catch (err) {
        console.error("[Reimbursement] Delete error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── PATCH /manager-action/:id — Manager approve/reject ──
export const HandleManagerApproveReject = async (req, res) => {
    try {
        const managerId = req.EMid || req.userId;
        const { id } = req.params;
        const { action, approvedAmount, remarks, rejectionReason } = req.body;

        if (!action || !['approve', 'reject'].includes(action)) {
            return res.status(400).json({ success: false, message: "action must be 'approve' or 'reject'" });
        }

        const reimbursement = await Reimbursement.findById(id);
        if (!reimbursement) {
            return res.status(404).json({ success: false, message: "Reimbursement not found" });
        }
        if (reimbursement.status !== 'Submitted') {
            return res.status(400).json({ success: false, message: "Only Submitted reimbursements can be acted on by manager" });
        }

        // Verify the employee PRIMARY-reports to this manager.
        // Matrix managers can view but not approve (visibility without approval authority).
        const employee = await Employee.findById(reimbursement.employee).select("reportingManagerIDs matrixManagerIDs").lean();
        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" });
        }
        const primaryIds = (employee.reportingManagerIDs || []).map(m => m.toString());
        const matrixIds = (employee.matrixManagerIDs || []).map(m => m.toString());
        // Also authorized if this employee primary-reports to someone who has an active
        // EXPENSE/ALL Approval Delegation naming this manager as delegatee.
        const delegatorIDs = (await getActiveDelegatorIDs(managerId, 'EXPENSE')).map(m => m.toString());
        const isDelegated = delegatorIDs.some(id => primaryIds.includes(id));
        if (!primaryIds.includes(managerId.toString()) && !isDelegated) {
            if (matrixIds.includes(managerId.toString())) {
                return res.status(403).json({ success: false, message: "You are a matrix (dotted-line) manager for this employee and cannot approve their reimbursement. Primary manager must act." });
            }
            return res.status(403).json({ success: false, message: "This employee does not report to you" });
        }

        const { displayName } = await getApproverDisplayName(req);

        if (action === 'approve') {
            reimbursement.status = 'Manager Approved';
            reimbursement.managerApprovedBy = managerId;
            reimbursement.managerApprovedByName = displayName;
            reimbursement.managerApprovedAt = new Date();
            reimbursement.managerRemarks = remarks || '';
            if (approvedAmount !== undefined) reimbursement.approvedAmount = approvedAmount;
            else reimbursement.approvedAmount = reimbursement.amount;
        } else {
            reimbursement.status = 'Rejected';
            reimbursement.rejectionReason = rejectionReason || '';
            reimbursement.rejectedBy = managerId;
            reimbursement.rejectedByName = displayName;
        }

        const oldSnapshot = { status: 'Submitted' };
        await reimbursement.save();
        const populated = await Reimbursement.findById(reimbursement._id)
            .populate('employee', 'firstname lastname empCode email')
            .lean();

        logAction(req, action === 'approve' ? "APPROVE" : "REJECT", "Reimbursement", reimbursement._id, "Reimbursement",
            oldSnapshot, { status: reimbursement.status, approvedAmount: reimbursement.approvedAmount, managerApprovedBy: managerId, rejectedBy: reimbursement.rejectedBy || null, remarks: remarks || rejectionReason || '' },
            `Reimbursement ${action}d by Manager ${displayName}`);

        return res.status(200).json({ success: true, message: `Reimbursement ${action}d`, data: populated });
    } catch (err) {
        console.error("[Reimbursement] ManagerAction error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── GET /team — Manager views team's submitted claims (primary approves, matrix sees only) ──
export const HandleGetTeamReimbursements = async (req, res) => {
    try {
        const managerId = req.EMid || req.userId;
        const { status, category } = req.query;

        const teamMembers = await Employee.find({
            $or: [{ reportingManagerIDs: managerId }, { matrixManagerIDs: managerId }]
        }).select("_id reportingManagerIDs").lean();
        const mgrStr = managerId?.toString();
        const primarySubIds = new Set(teamMembers
            .filter(m => (m.reportingManagerIDs || []).some(id => id.toString() === mgrStr))
            .map(m => m._id.toString()));
        const teamIds = teamMembers.map(m => m._id);

        const filter = { employee: { $in: teamIds } };
        if (status) {
            filter.status = status;
        } else {
            filter.status = { $in: ['Submitted', 'Manager Approved', 'HR Approved', 'Settled', 'Rejected'] };
        }
        if (category) filter.category = category;

        const docs = await Reimbursement.find(filter)
            .populate('employee', 'firstname lastname empCode email organizationID')
            .sort({ createdAt: -1 })
            .lean();

        const reimbursements = docs.map(r => ({
            ...r,
            isMatrixOnly: !primarySubIds.has(r.employee?._id?.toString())
        }));

        return res.status(200).json({ success: true, data: reimbursements });
    } catch (err) {
        console.error("[Reimbursement] GetTeam error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── PATCH /hr-action/:id — HR/Admin approve/reject ──
export const HandleHRApproveReject = async (req, res) => {
    try {
        const { id } = req.params;
        const { action, approvedAmount, remarks, rejectionReason } = req.body;

        if (!action || !['approve', 'reject'].includes(action)) {
            return res.status(400).json({ success: false, message: "action must be 'approve' or 'reject'" });
        }

        const reimbursement = await Reimbursement.findById(id);
        if (!reimbursement) {
            return res.status(404).json({ success: false, message: "Reimbursement not found" });
        }
        if (!(await guardOrgScope(req, res, reimbursement.organizationID))) return;

        // Allow HR to act on 'Manager Approved' or 'Submitted' (if no manager layer)
        if (!['Manager Approved', 'Submitted'].includes(reimbursement.status)) {
            return res.status(400).json({ success: false, message: "Reimbursement must be in 'Manager Approved' or 'Submitted' status for HR action" });
        }

        const { approverId, displayName } = await getApproverDisplayName(req);

        const approverRole = req.AdminId ? "Admin" : "HR";

        if (action === 'approve') {
            reimbursement.status = `${approverRole} Approved`;
            reimbursement.hrApprovedBy = approverId;
            reimbursement.hrApprovedByName = displayName;
            reimbursement.hrApprovedByRole = approverRole;
            reimbursement.hrApprovedAt = new Date();
            reimbursement.hrRemarks = remarks || '';
            if (approvedAmount !== undefined) reimbursement.approvedAmount = approvedAmount;
            else if (!reimbursement.approvedAmount) reimbursement.approvedAmount = reimbursement.amount;
        } else {
            reimbursement.status = 'Rejected';
            reimbursement.rejectionReason = rejectionReason || '';
            reimbursement.rejectedBy = approverId;
            reimbursement.rejectedByName = displayName;
        }

        const prevStatus = action === 'approve' ? (reimbursement.status === `${approverRole} Approved` ? 'Manager Approved' : reimbursement.status) : reimbursement.status;
        await reimbursement.save();
        const populated = await Reimbursement.findById(reimbursement._id)
            .populate('employee', 'firstname lastname empCode email')
            .lean();

        logAction(req, action === 'approve' ? "APPROVE" : "REJECT", "Reimbursement", reimbursement._id, "Reimbursement",
            { status: prevStatus },
            { status: reimbursement.status, approvedAmount: reimbursement.approvedAmount, hrApprovedBy: reimbursement.hrApprovedBy || null, rejectedBy: reimbursement.rejectedBy || null, remarks: remarks || rejectionReason || '' },
            `Reimbursement ${action}d by ${approverRole} ${displayName}`);

        return res.status(200).json({ success: true, message: `Reimbursement ${action}d by HR`, data: populated });
    } catch (err) {
        console.error("[Reimbursement] HRAction error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── POST /create-for-employee — Manager/HR/Admin creates a reimbursement on behalf of an employee ──
// Status lands at creator's own approval tier (skips creator's tier and below):
//   Manager creates  → 'Manager Approved'
//   HR creates       → 'HR Approved'
//   Admin creates    → 'Admin Approved'
// Scope checks per role:
//   Manager → employee must be in resolveManagedEmployeeIDs.allIDs (primary + matrix + team)
//   HR      → employee.organizationID must be in HR's scope (req.scopeOrganizationIDs)
//   Admin   → no scope restriction
export const HandleCreateReimbursementForEmployee = async (req, res) => {
    try {
        const { employeeID, category, title, amount, description, expenseDate, proofUrls, approvedAmount } = req.body;

        if (!employeeID) {
            return res.status(400).json({ success: false, message: "employeeID is required" });
        }
        if (!category || !title || !amount || !description || !expenseDate) {
            return res.status(400).json({ success: false, message: "category, title, amount, description, and expenseDate are required" });
        }

        const employee = await Employee.findById(employeeID).select("firstname lastname empCode organizationID reportingManagerIDs matrixManagerIDs").lean();
        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" });
        }

        // Determine creator role from token
        const isAdmin = !!req.AdminId;
        const isHR = !!req.HRid;
        const isManager = !!req.EMid;

        // Scope validation
        if (isManager) {
            const { allIDs } = await resolveManagedEmployeeIDs(req.EMid);
            if (!allIDs.includes(employee._id.toString())) {
                return res.status(403).json({ success: false, message: "This employee is not in your managed team" });
            }
        } else if (isHR) {
            // Was: checked req.scopeOrganizationIDs only (never req.ORGID's own-tree scope)
            // and only `if (scope.length > 0)` — a no-op for the default empty-grant HR,
            // letting any HR create a pre-approved reimbursement for any employee in any
            // org. guardOrgScope covers both own-org-tree AND explicit scope grant.
            if (!(await guardOrgScope(req, res, employee.organizationID))) return;
        } // Admin → no restriction

        const catCheck = await validateCategory(category, employee.organizationID);
        if (!catCheck.valid) return res.status(400).json({ success: false, message: catCheck.message });

        const { approverId, displayName } = await getApproverDisplayName(req);
        const now = new Date();
        const finalApprovedAmount = (approvedAmount !== undefined && approvedAmount !== null && approvedAmount !== '') ? Number(approvedAmount) : Number(amount);

        // Build doc with creator-tier stamps
        const doc = {
            employee: employee._id,
            organizationID: employee.organizationID,
            category: catCheck.matchedName,
            title,
            amount: Number(amount),
            description,
            expenseDate,
            proofUrls: proofUrls || [],
            approvedAmount: finalApprovedAmount,
            submittedAt: now,
            createdOnBehalfBy: approverId,
            createdOnBehalfByName: displayName,
            createdOnBehalfByRole: isAdmin ? 'Admin' : (isHR ? 'HR' : 'Manager'),
        };

        if (isManager) {
            doc.status = 'Manager Approved';
            doc.managerApprovedBy = approverId;
            doc.managerApprovedByName = displayName;
            doc.managerApprovedAt = now;
            doc.managerRemarks = 'Created and approved by manager on behalf of employee';
        } else if (isHR) {
            doc.status = 'HR Approved';
            doc.hrApprovedBy = approverId;
            doc.hrApprovedByName = displayName;
            doc.hrApprovedByRole = 'HR';
            doc.hrApprovedAt = now;
            doc.hrRemarks = 'Created and approved by HR on behalf of employee';
        } else if (isAdmin) {
            doc.status = 'Admin Approved';
            doc.hrApprovedBy = approverId;
            doc.hrApprovedByName = displayName;
            doc.hrApprovedByRole = 'Admin';
            doc.hrApprovedAt = now;
            doc.hrRemarks = 'Created and approved by admin on behalf of employee';
        } else {
            return res.status(403).json({ success: false, message: "Only Manager/HR/Admin can create on behalf of employees" });
        }

        const reimbursement = await Reimbursement.create(doc);

        logAction(req, "CREATE", "Reimbursement", reimbursement._id, "Reimbursement", null, reimbursement.toObject(),
            `Reimbursement created on behalf of ${employee.firstname} ${employee.lastname} (${employee.empCode}) by ${doc.createdOnBehalfByRole} ${displayName} — auto-${doc.status}`);

        const populated = await Reimbursement.findById(reimbursement._id)
            .populate('employee', 'firstname lastname empCode email organizationID')
            .populate('organizationID', 'name')
            .lean();

        return res.status(201).json({ success: true, message: "Reimbursement created on behalf of employee", data: populated });
    } catch (err) {
        console.error("[Reimbursement] CreateForEmployee error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── GET /all — HR/Admin lists all reimbursements ──
export const HandleGetAllReimbursements = async (req, res) => {
    try {
        const orgID = req.ORGID;
        const { status, category, employeeID } = req.query;

        const filter = {};
        if (orgID) {
            filter.organizationID = { $in: [...(await resolveScopedOrgIds(req))] };  // own tree ∪ grant — docs/ORG_SCOPE.md
        }
        if (status) filter.status = status;
        if (category) filter.category = category;
        if (employeeID) filter.employee = employeeID;

        const reimbursements = await Reimbursement.find(filter)
            .populate('employee', 'firstname lastname empCode email')
            .populate('organizationID', 'name')
            .sort({ createdAt: -1 })
            .lean();

        return res.status(200).json({ success: true, data: reimbursements });
    } catch (err) {
        console.error("[Reimbursement] GetAll error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── POST /bulk — Manager/HR/Admin creates reimbursement claims for MANY employees in one
// shot (Excel-import bridge, mirrors HandleCreateReimbursementForEmployee's tier-stamping
// per row: Manager → 'Manager Approved', HR → 'HR Approved', Admin → 'Admin Approved').
// All-or-none: every row is validated FIRST; nothing is written until every row passes
// (money records — see docs/feedback on bulk imports; contrast with Incentive's bulk
// endpoint, which is partial-success because it isn't creating net-new financial claims).
// Body: { rows: [{ employeeID, category, title, amount, description, expenseDate, proofUrls?, approvedAmount? }] }
export const HandleBulkCreateReimbursements = async (req, res) => {
    try {
        const { rows } = req.body;
        if (!Array.isArray(rows) || rows.length === 0) {
            return res.status(400).json({ success: false, message: "rows must be a non-empty array" });
        }
        if (rows.length > 500) {
            return res.status(400).json({ success: false, message: "A single import is limited to 500 rows — split into smaller batches" });
        }

        const isAdmin = !!req.AdminId;
        const isHR = !!req.HRid;
        const isManager = !!req.EMid;
        if (!isAdmin && !isHR && !isManager) {
            return res.status(403).json({ success: false, message: "Only Manager/HR/Admin can create on behalf of employees" });
        }

        let managedIDs = null;
        if (isManager) {
            const { allIDs } = await resolveManagedEmployeeIDs(req.EMid);
            managedIDs = new Set(allIDs);
        }

        const empIds = [...new Set(rows.map(r => String(r.employeeID || '')).filter(Boolean))];
        const employees = await Employee.find({ _id: { $in: empIds } })
            .select("firstname lastname organizationID").lean();
        const empMap = new Map(employees.map(e => [String(e._id), e]));

        // ── Pass 1: validate EVERY row, write nothing until all pass ──
        const errors = [];
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            const rowLabel = `Row ${i + 1}`;
            if (!r.employeeID) { errors.push(`${rowLabel}: employeeID is required`); continue; }
            const employee = empMap.get(String(r.employeeID));
            if (!employee) { errors.push(`${rowLabel}: employee not found`); continue; }

            if (isManager && !managedIDs.has(String(employee._id))) {
                errors.push(`${rowLabel}: ${employee.firstname} ${employee.lastname || ''} is not in your managed team`);
                continue;
            }
            if (!isManager && !isAdmin && !(await isOrgInScope(req, employee.organizationID))) {
                errors.push(`${rowLabel}: not authorized for ${employee.firstname} ${employee.lastname || ''}'s organization`);
                continue;
            }
            if (!r.category || !r.title || !r.amount || !r.description || !r.expenseDate) {
                errors.push(`${rowLabel}: category, title, amount, description, and expenseDate are required`);
                continue;
            }
            if (Number(r.amount) <= 0) { errors.push(`${rowLabel}: amount must be greater than 0`); continue; }
            if (r.title.trim().length > TITLE_MAX_LENGTH) { errors.push(`${rowLabel}: title cannot exceed ${TITLE_MAX_LENGTH} characters`); continue; }
            if (r.description.trim().length > DESCRIPTION_MAX_LENGTH) { errors.push(`${rowLabel}: description cannot exceed ${DESCRIPTION_MAX_LENGTH} characters`); continue; }
            const catCheck = await validateCategory(r.category, employee.organizationID);
            if (!catCheck.valid) { errors.push(`${rowLabel}: ${catCheck.message}`); continue; }
        }
        if (errors.length > 0) {
            return res.status(400).json({ success: false, message: `${errors.length} row(s) failed validation — nothing was saved`, errors });
        }

        // ── Pass 2: build + insert every doc, tier-stamped like the single on-behalf create ──
        const { approverId, displayName } = await getApproverDisplayName(req);
        const now = new Date();
        const docs = [];
        for (const r of rows) {
            const employee = empMap.get(String(r.employeeID));
            const catCheck = await validateCategory(r.category, employee.organizationID);
            const finalApprovedAmount = (r.approvedAmount !== undefined && r.approvedAmount !== null && r.approvedAmount !== '') ? Number(r.approvedAmount) : Number(r.amount);
            const doc = {
                employee: employee._id,
                organizationID: employee.organizationID,
                category: catCheck.matchedName,
                title: r.title,
                amount: Number(r.amount),
                description: r.description,
                expenseDate: r.expenseDate,
                proofUrls: r.proofUrls || [],
                approvedAmount: finalApprovedAmount,
                submittedAt: now,
                createdOnBehalfBy: approverId,
                createdOnBehalfByName: displayName,
                createdOnBehalfByRole: isAdmin ? 'Admin' : (isHR ? 'HR' : 'Manager'),
            };
            // Tier stamps mirror HandleCreateReimbursementForEmployee above — keep both in
            // sync by hand if the approval-tier rule ever changes.
            if (isManager) {
                doc.status = 'Manager Approved';
                doc.managerApprovedBy = approverId;
                doc.managerApprovedByName = displayName;
                doc.managerApprovedAt = now;
                doc.managerRemarks = 'Created and approved by manager via bulk import';
            } else if (isHR) {
                doc.status = 'HR Approved';
                doc.hrApprovedBy = approverId;
                doc.hrApprovedByName = displayName;
                doc.hrApprovedByRole = 'HR';
                doc.hrApprovedAt = now;
                doc.hrRemarks = 'Created and approved by HR via bulk import';
            } else {
                doc.status = 'Admin Approved';
                doc.hrApprovedBy = approverId;
                doc.hrApprovedByName = displayName;
                doc.hrApprovedByRole = 'Admin';
                doc.hrApprovedAt = now;
                doc.hrRemarks = 'Created and approved by admin via bulk import';
            }
            docs.push(doc);
        }

        const created = await Reimbursement.insertMany(docs);

        logAction(req, "CREATE", "Reimbursement", null, "Reimbursement", null,
            { count: created.length, totalAmount: docs.reduce((s, d) => s + d.amount, 0) },
            `Bulk reimbursement import: ${created.length} claim(s) created by ${isAdmin ? 'Admin' : (isHR ? 'HR' : 'Manager')} ${displayName}`);

        return res.status(201).json({ success: true, message: `${created.length} reimbursement claim(s) created`, created: created.length });
    } catch (err) {
        console.error("[Reimbursement] BulkCreate error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── PATCH /bulk-action — approve/reject MANY claims at once ──
// ONE handler for every caller type — branches on the token (req.EMid/req.HRid/req.AdminId),
// same as every other handler in this file, instead of a separate endpoint per role. Scope
// is already resolved from the token, so there is nothing a per-role duplicate would add.
// Body: { ids: [...], action: 'approve'|'reject', rejectionReason? }
// Per-row partial success — this only changes status on EXISTING claims, so a stale/
// out-of-scope id in the batch just gets skipped/failed rather than blocking every other
// valid row in the same click.
export const HandleBulkApproveReject = async (req, res) => {
    try {
        const { ids, action, rejectionReason } = req.body;
        if (!Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ success: false, message: "ids must be a non-empty array" });
        }
        if (!action || !['approve', 'reject'].includes(action)) {
            return res.status(400).json({ success: false, message: "action must be 'approve' or 'reject'" });
        }
        if (action === 'reject' && !rejectionReason?.trim()) {
            return res.status(400).json({ success: false, message: "rejectionReason is required to reject" });
        }

        const isAdmin = !!req.AdminId;
        const isManager = !!req.EMid;
        const callerId = req.AdminId || req.HRid || req.EMid || req.userId;

        // A direct-report caller (Manager) may only act on their own approval tier ('Submitted');
        // HR/Admin may also act on 'Manager Approved' — mirrors the single-item twins
        // HandleManagerApproveReject / HandleHRApproveReject above.
        const eligibleStatuses = isManager ? ['Submitted'] : ['Submitted', 'Manager Approved'];
        const claims = await Reimbursement.find({ _id: { $in: ids }, status: { $in: eligibleStatuses } })
            .populate('employee', 'reportingManagerIDs matrixManagerIDs');

        const delegatorIDs = isManager
            ? new Set((await getActiveDelegatorIDs(callerId, 'EXPENSE')).map(m => m.toString()))
            : null;

        const { approverId, displayName } = await getApproverDisplayName(req);
        const approverRole = isAdmin ? "Admin" : (isManager ? "Manager" : "HR");

        const results = { success: [], failed: [] };
        for (const claim of claims) {
            if (isManager) {
                const primaryIds = (claim.employee?.reportingManagerIDs || []).map(m => m.toString());
                const matrixIds = (claim.employee?.matrixManagerIDs || []).map(m => m.toString());
                const isDelegated = [...delegatorIDs].some(id => primaryIds.includes(id));
                if (!primaryIds.includes(String(callerId)) && !isDelegated) {
                    results.failed.push({ id: claim._id, reason: matrixIds.includes(String(callerId)) ? "Dotted-line reports cannot approve — the primary reporting line must act" : "This employee does not report to you" });
                    continue;
                }
            } else if (!(await isOrgInScope(req, claim.organizationID))) {
                results.failed.push({ id: claim._id, reason: "Not authorized for this organization" });
                continue;
            }

            const prevStatus = claim.status;
            if (action === 'approve') {
                if (isManager) {
                    claim.status = 'Manager Approved';
                    claim.managerApprovedBy = approverId;
                    claim.managerApprovedByName = displayName;
                    claim.managerApprovedAt = new Date();
                } else {
                    claim.status = `${approverRole} Approved`;
                    claim.hrApprovedBy = approverId;
                    claim.hrApprovedByName = displayName;
                    claim.hrApprovedByRole = approverRole;
                    claim.hrApprovedAt = new Date();
                }
                if (!claim.approvedAmount) claim.approvedAmount = claim.amount;
            } else {
                claim.status = 'Rejected';
                claim.rejectionReason = rejectionReason;
                claim.rejectedBy = approverId;
                claim.rejectedByName = displayName;
            }
            await claim.save();
            logAction(req, action === 'approve' ? "APPROVE" : "REJECT", "Reimbursement", claim._id, "Reimbursement",
                { status: prevStatus }, { status: claim.status },
                `Reimbursement ${action}d by ${approverRole} ${displayName} (bulk)`);
            results.success.push(claim._id);
        }

        // A requested id absent from `claims` (wrong status, or not found) was silently
        // never actioned — surfaced via the count mismatch in the response message.
        const notActionable = ids.length - claims.length;
        return res.status(200).json({
            success: true,
            message: `${results.success.length} ${action}d${results.failed.length ? `, ${results.failed.length} failed` : ''}${notActionable > 0 ? `, ${notActionable} skipped (not pending)` : ''}`,
            data: results
        });
    } catch (err) {
        console.error("[Reimbursement] BulkApproveReject error:", err.message);
        return res.status(500).json({ success: false, message: err.message });
    }
};
