import { Loan } from "../models/Loan.model.js";
import { Employee } from "../models/Employee.model.js";
import { HumanResources } from "../models/HR.model.js";
import { Admin } from "../models/Admin.model.js";
import { guardOrgScope, resolveScopedOrgIds } from '../utils/orgScopeGuard.js';
import { logAction } from "../utils/logger.js";
import { resolveMaskingContext, resolveMaskedFieldsForEmployee, maskResponseData } from "../utils/authUtils.js";

// Helper to resolve creator/approver info
const resolveActorInfo = async (req) => {
    if (req.AdminId) {
        const admin = await Admin.findById(req.AdminId).select('firstname lastname');
        const name = admin ? `${admin.firstname} ${admin.lastname}`.trim() : 'Admin';
        return { id: req.AdminId, name, role: 'Admin' };
    } else if (req.HRid) {
        const hr = await HumanResources.findById(req.HRid).select('firstname lastname');
        const name = hr ? `${hr.firstname} ${hr.lastname}`.trim() : 'HR';
        return { id: req.HRid, name, role: req.Role || 'HR' };
    } else if (req.EMid) {
        const emp = await Employee.findById(req.EMid).select('firstname lastname role');
        const name = emp ? `${emp.firstname} ${emp.lastname}`.trim() : 'Manager';
        return { id: req.EMid, name, role: emp?.role || 'Manager' };
    }
    return { id: null, name: 'System', role: 'System' };
};

// Helper to append entries to the modification log
const appendModificationLog = async (loan, action, actor, changes = [], remarks = "") => {
    if (!loan.modificationLog) loan.modificationLog = [];
    loan.modificationLog.push({
        action,
        changedBy: actor,
        timestamp: new Date(),
        changes,
        remarks
    });
    return loan;
};

// Helper: Generate repayment schedule (reducing-balance amortization)
// interestRate: annual rate in percent (e.g. 12 for 12% p.a.). 0 = flat/no interest.
const generateRepaymentSchedule = (loanAmount, tenureMonths, emiAmount, startDate, paidInstallments = 0, interestRate = 0) => {
    const schedule = [];
    let currentBalance = Number(loanAmount);
    let currentMonth = Number(startDate.month);
    let currentYear = Number(startDate.year);
    const monthlyRate = Number(interestRate) / 100 / 12;

    for (let i = 0; i < tenureMonths; i++) {
        const openingBalance = Math.round(currentBalance * 100) / 100;
        const interestAmount = Math.round(openingBalance * monthlyRate * 100) / 100;
        const principal = Math.max(0, Math.round((emiAmount - interestAmount) * 100) / 100);
        const closingBalance = Math.max(0, Math.round((openingBalance - principal) * 100) / 100);

        schedule.push({
            month: currentMonth,
            year: currentYear,
            openingBalance,
            emiAmount,
            interestAmount,
            closingBalance,
            status: i < paidInstallments ? 'Paid' : 'Scheduled',
            remarks: i < paidInstallments ? 'Marked as Paid during entry' : ''
        });

        currentBalance = closingBalance;
        currentMonth++;
        if (currentMonth > 12) {
            currentMonth = 1;
            currentYear++;
        }
    }
    return schedule;
};

// Create a new loan request
export const HandleCreateLoan = async (req, res) => {
    try {
        const {
            employeeID,
            loanAmount,
            tenureMonths,
            startDate,
            recoveryStart,
            description,
            paidInstallments,
            loanType,
            interestRate
        } = req.body;

        if (!employeeID || !loanAmount || !tenureMonths || !startDate) {
            return res.status(400).json({ success: false, message: "Missing required fields" });
        }

        const employee = await Employee.findById(employeeID);
        if (!employee || employee.status !== 'Active') {
            return res.status(403).json({ success: false, message: "Loan creation denied: Employee is not active" });
        }

        // Hierarchy Check: Can only create for self or descendants (Admins bypass this check)
        if (!req.AdminId) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedIds = [...(await resolveScopedOrgIds(req))];
            if (!employee.organizationID || !allowedIds.includes(employee.organizationID.toString())) {
                return res.status(403).json({ success: false, message: "Not authorized for this organization" });
            }
        }

        const actor = await resolveActorInfo(req);
        const rate = Number(interestRate) || 0;
        const monthlyRate = rate / 100 / 12;

        // EMI formula: if interest > 0 use reducing-balance formula, else flat division
        let emiAmount;
        if (monthlyRate > 0) {
            emiAmount = Math.round(
                (Number(loanAmount) * monthlyRate * Math.pow(1 + monthlyRate, Number(tenureMonths))) /
                (Math.pow(1 + monthlyRate, Number(tenureMonths)) - 1) * 100
            ) / 100;
        } else {
            emiAmount = Math.round((Number(loanAmount) / Number(tenureMonths)) * 100) / 100;
        }

        // Support backdated/pre-paid loans
        const alreadyPaid = Math.min(Number(paidInstallments) || 0, Number(tenureMonths));
        const paidAmount = Math.round(alreadyPaid * emiAmount * 100) / 100;
        const remainingBalance = Math.max(Math.round((Number(loanAmount) - paidAmount) * 100) / 100, 0);
        const finalStatus = remainingBalance === 0 ? 'Completed' : 'Approved';

        // Use recoveryStart if provided, otherwise default to startDate
        const effectiveRecStart = {
            month: recoveryStart?.month || startDate.month,
            year: recoveryStart?.year || startDate.year
        };

        const schedule = generateRepaymentSchedule(loanAmount, tenureMonths, emiAmount, effectiveRecStart, alreadyPaid, rate);

        const newLoan = new Loan({
            employee: employeeID,
            organizationID: employee.organizationID,
            requestedAmount: Number(loanAmount),
            approvedAmount: Number(loanAmount),
            loanAmount: Number(loanAmount),
            applicationDate: new Date(),
            approvalDate: alreadyPaid > 0 ? new Date() : undefined,
            tenureMonths: Number(tenureMonths),
            emiAmount,
            interestRate: rate,
            paidAmount,
            paidInstallments: alreadyPaid,
            remainingBalance,
            startDate,
            recoveryStart: effectiveRecStart,
            loanType: loanType || 'Loan',
            description,
            repaymentSchedule: schedule,
            createdBy: actor,
            approvedBy: alreadyPaid > 0 ? actor : undefined,
            status: alreadyPaid > 0 ? finalStatus : 'Pending',
            applicationSource: actor.role === 'Admin' ? 'Admin' : (actor.role === 'Manager' ? 'Manager' : 'HR')
        });

        await appendModificationLog(newLoan, "INITIAL_CREATE", actor, [], `Loan created by ${actor.role}`);
        await newLoan.save();

        const populatedLoan = await Loan.findById(newLoan._id).populate('employee', 'firstname lastname empCode');

        logAction(req, "CREATE", "Loan", newLoan._id, "Loan", null, newLoan.toObject(),
            `Loan Created: ₹${loanAmount} for Employee ${employee.firstname} ${employee.lastname || ""} (${employee.empCode}), Tenure: ${tenureMonths} months`
        )

        res.status(201).json({
            success: true,
            message: "Loan request created successfully",
            data: populatedLoan
        });
    } catch (error) {
        console.error("Create Loan Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Employee Self-Apply for Loan
export const HandleApplyLoan = async (req, res) => {
    try {
        const {
            loanAmount,
            tenureMonths,
            startDate,
            description,
            loanType,
            interestRate
        } = req.body;

        if (!loanAmount || !tenureMonths || !startDate) {
            return res.status(400).json({ success: false, message: "Missing required fields" });
        }

        const employee = await Employee.findById(req.EMid);
        if (!employee || employee.status !== 'Active') {
            return res.status(403).json({ success: false, message: "Loan application denied: Employee is not active" });
        }

        const actor = await resolveActorInfo(req);
        const rate = Number(interestRate) || 0;
        const monthlyRate = rate / 100 / 12;
        let emiAmount;
        if (monthlyRate > 0) {
            emiAmount = Math.round(
                (Number(loanAmount) * monthlyRate * Math.pow(1 + monthlyRate, Number(tenureMonths))) /
                (Math.pow(1 + monthlyRate, Number(tenureMonths)) - 1) * 100
            ) / 100;
        } else {
            emiAmount = Math.round((Number(loanAmount) / Number(tenureMonths)) * 100) / 100;
        }

        const newLoan = new Loan({
            employee: req.EMid,
            organizationID: employee.organizationID,
            requestedAmount: Number(loanAmount),
            loanAmount: Number(loanAmount),
            applicationDate: new Date(),
            tenureMonths: Number(tenureMonths),
            emiAmount,
            interestRate: rate,
            paidAmount: 0,
            paidInstallments: 0,
            remainingBalance: Number(loanAmount),
            startDate,
            recoveryStart: startDate,
            loanType: loanType || 'Loan',
            description,
            createdBy: actor,
            status: 'Pending',
            applicationSource: (req.Role === 'Manager' || employee.role === 'Manager') ? 'Manager' : 'Employee'
        });

        // ── Dynamic Workflow Integration ─────────────────────────────────────────
        const { initiateWorkflow } = await import("../utils/workflowEngine.js");
        const workflowInstance = await initiateWorkflow({
            event: 'LOAN_REQUEST',
            orgId: employee.organizationID,
            targetId: newLoan._id,
            targetModel: 'Loan',
            requesterId: req.EMid
        });

        if (workflowInstance) {
            newLoan.workflowInstanceID = workflowInstance._id;
            newLoan.status = 'Pending';
        }

        await appendModificationLog(newLoan, "SELF_APPLY", actor, [], `Loan applied by ${newLoan.applicationSource}`);
        await newLoan.save();

        logAction(req, "APPLY", "Loan", newLoan._id, "Loan", null, newLoan.toObject(),
            `Loan Applied: ₹${loanAmount} by Employee ${employee.firstname} ${employee.lastname || ""} (${employee.empCode})`
        )

        // ── Notify managers: loan applied (non-blocking) ──
        // Primary managers are approvers. Matrix managers get an FYI only. Fires regardless of
        // whether a dynamic ApprovalWorkflow is configured for LOAN_REQUEST — same as
        // Leave.controller.js's HandleApplyLeave, so the manager is notified even on the legacy
        // (no-workflow-configured) path where nothing else would have told them.
        try {
            const { default: NotificationService } = await import("../utils/NotificationService.js");
            const { resolveEmployeeManagers } = await import("../utils/managerTeamScope.js");
            const empName = `${employee.firstname} ${employee.lastname || ""}`.trim();
            const orgID = employee.organizationID;
            const { primaryIds, matrixIds } = await resolveEmployeeManagers(employee);
            const emitOne = async (ids, title, body) => {
                if (!ids.length) return;
                await NotificationService.emit({
                    type: "loanApplied", orgID, title, body,
                    recipients: ids.map(id => ({ user: id })),
                    link: "/dashboard/loans", relatedModel: "Loan", relatedId: newLoan._id,
                });
            };
            if (primaryIds.length > 0) {
                await emitOne(primaryIds, "Loan Request", `${empName} applied for a ${newLoan.loanType} of ₹${Number(loanAmount).toLocaleString('en-IN')}`);
            }
            if (matrixIds.length > 0) {
                await emitOne(matrixIds, "Loan Request (FYI)", `${empName} (matrix report) applied for a ${newLoan.loanType} of ₹${Number(loanAmount).toLocaleString('en-IN')}. Primary manager will approve.`);
            }
        } catch (_) { /* non-fatal */ }

        res.status(201).json({
            success: true,
            message: "Loan application submitted successfully",
            data: newLoan
        });
    } catch (error) {
        console.error("Apply Loan Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Approve a loan (HR-Admin only)
export const HandleApproveLoan = async (req, res) => {
    try {
        const { id } = req.params;
        const loan = await Loan.findById(id);
        if (!loan) return res.status(404).json({ success: false, message: "Loan not found" });

        // Access check for Approval: Admin, HR (in org), or Reporting Manager. MUST run
        // before the workflow redirect below — this used to return early on a
        // workflow-enabled loan before this check ever ran, letting any HR-Admin or
        // Manager approve/advance a workflow loan belonging to an org/team they don't
        // manage (processWorkflowAction itself performs no authorization of its own).
        let isAuthorized = false;

        if (req.AdminId) {
            isAuthorized = true;
        } else if (req.HRid) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedIds = [...(await resolveScopedOrgIds(req))];
            if (allowedIds.includes(loan.organizationID.toString())) {
                isAuthorized = true;
            }
        } else if (req.EMid) {
            // Check if this manager is in the employee's reporting manager list
            const emp = await Employee.findById(loan.employee);
            if (emp) {
                const managerIdStr = req.EMid.toString();
                const isReportingManager = emp.reportingManagerIDs.some(mid => (mid?._id || mid)?.toString() === managerIdStr);
                const isTeamMember = await Employee.exists({ _id: loan.employee, reportingManagerIDs: req.EMid });

                if (isReportingManager || isTeamMember) {
                    if (loan.employee.toString() === managerIdStr) {
                        return res.status(403).json({ success: false, message: "You cannot approve your own loan" });
                    }
                    isAuthorized = true;
                }
            }
        }
        if (!isAuthorized) {
            return res.status(403).json({ success: false, message: "Not authorized to approve this loan" });
        }

        // ── Dynamic Workflow Redirect ──────────────────────────────────────────
        if (loan.workflowInstanceID) {
            const { processWorkflowAction, getStageReviewers } = await import("../utils/workflowEngine.js");
            const actor = await resolveActorInfo(req);
            // The `isAuthorized` check above is org/reporting-manager SCOPE only — it does not
            // confirm the caller is the specific reviewer THIS stage names (a Role/SpecificUser/
            // DepartmentHead stage can require someone narrower than "anyone with loan-approval
            // access to this org"). Same per-stage check HandleProcessAction (the dedicated
            // workflow-action route) already enforces; processWorkflowAction itself performs
            // none. Admin bypasses, same exception HandleProcessAction grants.
            if (actor.role !== 'Admin') {
                const reviewers = await getStageReviewers(loan.workflowInstanceID);
                const isStageAuthorized = reviewers.some(r => r.id.toString() === actor.id.toString());
                if (!isStageAuthorized) {
                    return res.status(403).json({ success: false, message: "You are not an authorized reviewer for this loan's current approval stage." });
                }
            }
            const result = await processWorkflowAction({
                instanceId: loan.workflowInstanceID,
                reviewerId: actor.id,
                reviewerModel: actor.role === 'Admin' ? 'Admin' : (actor.role === 'HR' ? 'HumanResources' : 'Employee'),
                reviewerName: actor.name,
                action: 'APPROVE',
                remarks: req.body.remarks || "Approved via Workflow"
            });
            return res.status(200).json({ success: true, message: `Workflow processed: ${result.status}`, data: result });
        }

        const actor = await resolveActorInfo(req);
        const { approvedAmount, startDate, recoveryStart, tenureMonths } = req.body;
        const oldStatus = loan.status;

        // Manager approval → Under Review (awaiting HR/Admin final approval)
        // HR/Admin approval → Approved (with optional amount modification)
        if (req.EMid && !req.HRid && !req.AdminId) {
            // Manager approving
            loan.status = 'Under Review';
            await appendModificationLog(loan, "MANAGER_APPROVE", actor,
                [{ field: 'status', oldValue: oldStatus, newValue: 'Under Review' }],
                `Loan forwarded for HR approval by Manager ${actor.name}`
            );
        } else {
            // HR/Admin approving — optionally modify amount
            const changes = [{ field: 'status', oldValue: oldStatus, newValue: 'Approved' }];

            if (approvedAmount !== undefined && Number(approvedAmount) !== loan.loanAmount) {
                changes.push({ field: 'loanAmount', oldValue: loan.loanAmount, newValue: Number(approvedAmount) });
                changes.push({ field: 'approvedAmount', oldValue: loan.approvedAmount, newValue: Number(approvedAmount) });
                loan.approvedAmount = Number(approvedAmount);
                loan.loanAmount = Number(approvedAmount);
                loan.remainingBalance = Number(approvedAmount);
                // Recalculate EMI
                const newTenure = tenureMonths ? Number(tenureMonths) : loan.tenureMonths;
                loan.tenureMonths = newTenure;
                loan.emiAmount = Math.round((Number(approvedAmount) / newTenure) * 100) / 100;
            } else {
                loan.approvedAmount = loan.approvedAmount || loan.loanAmount;
            }

            if (startDate) loan.startDate = startDate;
            if (recoveryStart) loan.recoveryStart = recoveryStart;

            loan.status = 'Approved';
            loan.approvalDate = new Date();
            loan.approvedBy = actor;

            await appendModificationLog(loan, "APPROVE", actor, changes, "Loan approved");

            // Generate schedule upon approval if not already exists
            if (!loan.repaymentSchedule || loan.repaymentSchedule.length === 0) {
                loan.repaymentSchedule = generateRepaymentSchedule(
                    loan.loanAmount,
                    loan.tenureMonths,
                    loan.emiAmount,
                    loan.startDate || loan.recoveryStart,
                    loan.paidInstallments
                );
            } else if (approvedAmount !== undefined) {
                // Regenerate schedule if amount was changed
                loan.repaymentSchedule = generateRepaymentSchedule(
                    loan.loanAmount,
                    loan.tenureMonths,
                    loan.emiAmount,
                    loan.startDate || loan.recoveryStart,
                    loan.paidInstallments
                );
            }
        }

        await loan.save();

        logAction(req, "APPROVE", "Loan", loan._id, "Loan", {}, loan.toObject(),
            `Loan ${loan.status}: ₹${loan.loanAmount} for employee ${loan.employee}`
        );

        res.status(200).json({
            success: true,
            message: loan.status === 'Under Review' ? "Loan forwarded for HR approval" : "Loan approved successfully",
            data: loan
        });
    } catch (error) {
        console.error("Approve Loan Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Reject a loan
export const HandleRejectLoan = async (req, res) => {
    try {
        const { id } = req.params;
        const loan = await Loan.findById(id);

        if (!loan) return res.status(404).json({ success: false, message: "Loan not found" });

        // Access check for Rejection (Same as approval)
        let isAuthorized = false;
        if (req.AdminId) isAuthorized = true;
        else if (req.HRid) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedIds = [...(await resolveScopedOrgIds(req))];
            if (allowedIds.includes(loan.organizationID.toString())) isAuthorized = true;
        } else if (req.EMid) {
            const emp = await Employee.findById(loan.employee);
            if (emp) {
                const managerIdStr = req.EMid.toString();
                const isReportingManager = emp.reportingManagerIDs.some(mid => (mid?._id || mid)?.toString() === managerIdStr);
                // Also allow if this manager's team query originally surfaced this loan
                const isTeamMember = await Employee.exists({ _id: loan.employee, reportingManagerIDs: req.EMid });

                if (isReportingManager || isTeamMember) {
                    if (loan.employee.toString() === managerIdStr) {
                        return res.status(403).json({ success: false, message: "You cannot reject your own loan" });
                    }
                    isAuthorized = true;
                }
            }
        }

        if (!isAuthorized) {
            return res.status(403).json({ success: false, message: "Not authorized to reject this loan" });
        }

        // ── Dynamic Workflow Redirect ──────────────────────────────────────────
        // Same rule as HandleApproveLoan — a loan tied to a dynamic workflow must be
        // processed through the engine's own stages. This was previously MISSING here
        // entirely: rejecting a workflow-engine loan always mutated `loan.status` directly,
        // regardless of `workflowInstanceID`, leaving any in-flight WorkflowInstance
        // orphaned every time (not just on an authorization miss).
        if (loan.workflowInstanceID) {
            const { processWorkflowAction, getStageReviewers } = await import("../utils/workflowEngine.js");
            const actor = await resolveActorInfo(req);
            if (actor.role !== 'Admin') {
                const reviewers = await getStageReviewers(loan.workflowInstanceID);
                const isStageAuthorized = reviewers.some(r => r.id.toString() === actor.id.toString());
                if (!isStageAuthorized) {
                    return res.status(403).json({ success: false, message: "You are not an authorized reviewer for this loan's current approval stage." });
                }
            }
            const result = await processWorkflowAction({
                instanceId: loan.workflowInstanceID,
                reviewerId: actor.id,
                reviewerModel: actor.role === 'Admin' ? 'Admin' : (actor.role === 'HR' ? 'HumanResources' : 'Employee'),
                reviewerName: actor.name,
                action: 'REJECT',
                remarks: req.body.rejectionReason || "Rejected via Workflow"
            });
            return res.status(200).json({ success: true, message: `Workflow processed: ${result.status}`, data: result });
        }

        if (['Rejected', 'Completed'].includes(loan.status)) {
            return res.status(400).json({ success: false, message: `Cannot reject a loan that is already ${loan.status}` });
        }

        const actor = await resolveActorInfo(req);
        const { rejectionReason } = req.body;

        const oldStatus = loan.status;
        loan.status = 'Rejected';
        loan.rejectionReason = rejectionReason || "Rejected by authority";
        loan.rejectedBy = actor;
        loan.rejectionDate = new Date();

        await appendModificationLog(loan, "REJECT", actor,
            [{ field: 'status', oldValue: oldStatus, newValue: 'Rejected' }],
            `Loan rejected. Reason: ${loan.rejectionReason}`
        );

        await loan.save();

        logAction(req, "REJECT", "Loan", loan._id, "Loan", {}, loan.toObject(),
            `Loan Rejected: ₹${loan.loanAmount} for employee ${loan.employee}`
        )

        res.status(200).json({ success: true, message: "Loan rejected", data: loan });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Get all loans with filters
export const HandleGetAllLoans = async (req, res) => {
    try {
        // Admin sees all loans (active employees only); HR sees only their org hierarchy
        let loans;
        if (req.userType === 'Admin') {
            const activeEmployees = await Employee.find({ status: 'Active' }).select('_id');
            const activeEmployeeIds = activeEmployees.map(e => e._id);
            loans = await Loan.find({ employee: { $in: activeEmployeeIds } })
                .populate({ path: 'employee', select: 'firstname lastname empCode organizationID', populate: { path: 'organizationID', select: 'name' } })
                .sort({ createdAt: -1 });
        } else {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedIds = [...(await resolveScopedOrgIds(req))];

            // Filter by Active status
            const activeEmployees = await Employee.find({ organizationID: { $in: allowedIds }, status: 'Active' }).select('_id');
            const activeEmployeeIds = activeEmployees.map(e => e._id);

            loans = await Loan.find({ organizationID: { $in: allowedIds }, employee: { $in: activeEmployeeIds } })
                .populate({ path: 'employee', select: 'firstname lastname empCode status organizationID', populate: { path: 'organizationID', select: 'name' } })
                .sort({ createdAt: -1 });
        }

        res.status(200).json({
            success: true,
            data: loans
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Delete a loan (only if pending)
export const HandleDeleteLoan = async (req, res) => {
    try {
        const { id } = req.params;
        const loan = await Loan.findById(id);
        if (!loan) return res.status(404).json({ success: false, message: "Loan not found" });

        if (loan.status !== 'Pending') {
            return res.status(400).json({ success: false, message: "Only pending loans can be deleted" });
        }

        // Org hierarchy check (Admins bypass)
        if (!req.AdminId && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedIds = [...(await resolveScopedOrgIds(req))];
            if (!loan.organizationID || !allowedIds.includes(loan.organizationID.toString())) {
                return res.status(403).json({ success: false, message: "Not authorized to delete this loan" });
            }
        }

        logAction(req, "DELETE", "Loan", loan._id, "Loan", loan.toObject(), null,
            `Loan Deleted: ₹${loan.loanAmount} for employee ${loan.employee} (was Pending)`
        )
        await Loan.findByIdAndDelete(id);
        res.status(200).json({ success: true, message: "Loan deleted successfully" });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Employee: Get own loans
export const HandleGetMyLoans = async (req, res) => {
    try {
        const loans = await Loan.find({ employee: req.EMid })
            .sort({ createdAt: -1 });

        res.status(200).json({ success: true, data: loans });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Manager: Get own loans + team (primary + matrix) loans.
// Matrix subordinates are visible for awareness but approval endpoint primary-only.
export const HandleGetTeamLoans = async (req, res) => {
    try {
        const managerId = req.EMid;
        const teamMembers = await Employee.find(
            { $or: [{ reportingManagerIDs: managerId }, { matrixManagerIDs: managerId }], status: 'Active' },
            '_id firstname lastname empCode reportingManagerIDs'
        ).lean();

        const mgrStr = managerId?.toString();
        const primarySubIds = new Set(teamMembers
            .filter(m => (m.reportingManagerIDs || []).some(id => id.toString() === mgrStr))
            .map(m => m._id.toString()));

        const teamIds = teamMembers.map(e => e._id);

        const loansDocs = await Loan.find({
            employee: { $in: teamIds }
        })
            .populate({ path: 'employee', select: 'firstname lastname empCode status organizationID', populate: { path: 'organizationID', select: 'name' } })
            .sort({ createdAt: -1 })
            .lean();

        const loans = loansDocs.map(l => ({
            ...l,
            isMatrixOnly: !primarySubIds.has(l.employee?._id?.toString())
        }));

        res.status(200).json({
            success: true,
            data: loans,
            teamMembers
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Skip an EMI for a specific month
export const HandleSkipEMI = async (req, res) => {
    try {
        const { id } = req.params;
        const { month, year, remarks } = req.body;

        const loan = await Loan.findById(id);
        if (!loan) return res.status(404).json({ success: false, message: "Loan not found" });
        if (!(await guardOrgScope(req, res, loan.organizationID))) return;

        if (!['Approved', 'Disbursed'].includes(loan.status)) {
            return res.status(400).json({ success: false, message: "EMI can only be skipped on Approved or Disbursed loans" });
        }

        if (!loan.repaymentSchedule || loan.repaymentSchedule.length === 0) {
            return res.status(400).json({ success: false, message: "No repayment schedule found for this loan" });
        }

        const m = Number(month);
        const y = Number(year);

        const scheduleIdx = loan.repaymentSchedule.findIndex(s => s.month === m && s.year === y);
        if (scheduleIdx === -1) return res.status(400).json({ success: false, message: "Month not found in schedule" });

        const currentEntry = loan.repaymentSchedule[scheduleIdx];
        if (currentEntry.status === 'Paid') {
            return res.status(400).json({ success: false, message: "Cannot skip an already paid EMI" });
        }

        // Mark as skipped
        currentEntry.status = 'Skipped';
        currentEntry.emiAmount = 0;
        currentEntry.closingBalance = currentEntry.openingBalance;
        currentEntry.remarks = remarks || "Skipped by Admin";

        // Shift only Scheduled entries after the skipped one; preserve Paid/Skipped history intact
        let nextBalance = currentEntry.closingBalance;
        let runningMonth = currentEntry.month + 1;
        let runningYear = currentEntry.year;
        if (runningMonth > 12) { runningMonth = 1; runningYear++; }

        for (let i = scheduleIdx + 1; i < loan.repaymentSchedule.length; i++) {
            const entry = loan.repaymentSchedule[i];
            // Only shift Scheduled entries — leave Paid/Skipped history untouched
            if (entry.status !== 'Scheduled') continue;
            entry.month = runningMonth;
            entry.year = runningYear;
            entry.openingBalance = nextBalance;
            entry.closingBalance = Math.max(0, Math.round((nextBalance - loan.emiAmount) * 100) / 100);
            nextBalance = entry.closingBalance;
            runningMonth++;
            if (runningMonth > 12) { runningMonth = 1; runningYear++; }
        }

        // If balance remains after all scheduled entries were shifted, append a final entry
        if (nextBalance > 0) {
            loan.repaymentSchedule.push({
                month: runningMonth,
                year: runningYear,
                openingBalance: nextBalance,
                emiAmount: Math.round(nextBalance * 100) / 100,
                closingBalance: 0,
                status: 'Scheduled'
            });
        }

        const actor = await resolveActorInfo(req);
        await appendModificationLog(loan, "SKIP_EMI", actor,
            [{ field: 'schedule', oldValue: `${m}/${y} Scheduled`, newValue: `${m}/${y} Skipped` }],
            remarks || `EMI for ${month}/${year} skipped`
        );

        await loan.save();

        logAction(req, "UPDATE", "Loan", loan._id, "Loan", {}, loan.toObject(),
            `Loan EMI Skipped: ${month}/${year} for employee ${loan.employee}`
        );

        res.status(200).json({
            success: true,
            message: `EMI for ${month}/${year} skipped and schedule updated`,
            data: loan
        });
    } catch (error) {
        console.error("Skip EMI Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Mark an EMI as Paid manually
export const HandleMarkEMIPaid = async (req, res) => {
    try {
        const { id } = req.params;
        const { month, year, remarks } = req.body;

        const loan = await Loan.findById(id);
        if (!loan) return res.status(404).json({ success: false, message: "Loan not found" });
        if (!(await guardOrgScope(req, res, loan.organizationID))) return;

        const m = Number(month);
        const y = Number(year);

        const scheduleIdx = loan.repaymentSchedule.findIndex(s => s.month === m && s.year === y);
        if (scheduleIdx === -1) return res.status(400).json({ success: false, message: "Month not found in schedule" });

        const entry = loan.repaymentSchedule[scheduleIdx];
        if (entry.status === 'Paid') {
            return res.status(400).json({ success: false, message: "EMI already marked as Paid" });
        }

        // Use totalDeducted if pre-configured (Extra Recovery / Partial EMI), else fall back to emiAmount
        const paidAmt = entry.totalDeducted || entry.emiAmount;
        entry.status = 'Paid';
        entry.remarks = remarks || "Marked as Paid manually";

        // Update loan totals
        loan.paidAmount = Math.round((loan.paidAmount + paidAmt) * 100) / 100;
        loan.remainingBalance = Math.max(0, Math.round((loan.remainingBalance - paidAmt) * 100) / 100);
        loan.paidInstallments += 1;

        if (loan.remainingBalance === 0) {
            loan.status = 'Completed';
        }

        const actor = await resolveActorInfo(req);
        await appendModificationLog(loan, "MARK_EMI_PAID", actor,
            [{ field: 'schedule', oldValue: `${m}/${y} ${entry.status}`, newValue: `${m}/${y} Paid` },
             { field: 'paidAmount', oldValue: Math.round((loan.paidAmount - paidAmt) * 100) / 100, newValue: loan.paidAmount },
             { field: 'remainingBalance', oldValue: Math.round((loan.remainingBalance + paidAmt) * 100) / 100, newValue: loan.remainingBalance }],
            remarks || `EMI for ${month}/${year} marked as Paid manually`
        );

        await loan.save();

        logAction(req, "UPDATE", "Loan", loan._id, "Loan", {}, loan.toObject(),
            `Loan EMI Marked Paid: ${month}/${year} for employee ${loan.employee}`
        );

        res.status(200).json({
            success: true,
            message: `EMI for ${month}/${year} marked as Paid`,
            data: loan
        });
    } catch (error) {
        console.error("Mark EMI Paid Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Revert a manually-marked EMI back to Scheduled — undoes a wrong-month "Mark as Paid"
// mistake (e.g. August's EMI was accidentally marked Paid against September's schedule
// entry). Reverting restores the entry to 'Scheduled' so the salary engine
// (utils/salaryEngine.js) can pick it up and deduct it again on the correct payroll run.
export const HandleRevertEMIPaid = async (req, res) => {
    try {
        const { id } = req.params;
        const { month, year, remarks } = req.body;

        const loan = await Loan.findById(id);
        if (!loan) return res.status(404).json({ success: false, message: "Loan not found" });
        if (!(await guardOrgScope(req, res, loan.organizationID))) return;

        const m = Number(month);
        const y = Number(year);

        const scheduleIdx = loan.repaymentSchedule.findIndex(s => s.month === m && s.year === y);
        if (scheduleIdx === -1) return res.status(400).json({ success: false, message: "Month not found in schedule" });

        const entry = loan.repaymentSchedule[scheduleIdx];
        if (entry.status !== 'Paid') {
            return res.status(400).json({ success: false, message: "This EMI is not marked as Paid" });
        }
        // An entry Paid via a locked salary calculation must be reversed by unlocking that
        // calculation instead — SalaryCalculation.controller.js's HandleLockSalary unlock path
        // is what keeps the calc's own loanBreakdown record in sync; reverting it here would
        // desync the loan ledger from the (still-locked) payslip that already deducted it.
        if (entry.remarks?.startsWith('Deducted via salary calculation')) {
            return res.status(400).json({ success: false, message: "This EMI was deducted via a locked salary calculation. Unlock that salary calculation to reverse it instead." });
        }

        const paidAmt = entry.totalDeducted || entry.emiAmount;
        entry.status = 'Scheduled';
        entry.remarks = remarks || "Reverted to Scheduled manually";

        loan.paidAmount = Math.max(0, Math.round((loan.paidAmount - paidAmt) * 100) / 100);
        loan.remainingBalance = Math.round((loan.remainingBalance + paidAmt) * 100) / 100;
        loan.paidInstallments = Math.max(0, loan.paidInstallments - 1);

        if (loan.remainingBalance > 0 && loan.status === 'Completed') {
            loan.status = 'Disbursed';
        }

        const actor = await resolveActorInfo(req);
        await appendModificationLog(loan, "REVERT_EMI_PAID", actor,
            [{ field: 'schedule', oldValue: `${m}/${y} Paid`, newValue: `${m}/${y} Scheduled` },
             { field: 'paidAmount', oldValue: Math.round((loan.paidAmount + paidAmt) * 100) / 100, newValue: loan.paidAmount },
             { field: 'remainingBalance', oldValue: Math.round((loan.remainingBalance - paidAmt) * 100) / 100, newValue: loan.remainingBalance }],
            remarks || `EMI for ${month}/${year} reverted to Scheduled`
        );

        await loan.save();

        logAction(req, "UPDATE", "Loan", loan._id, "Loan", {}, loan.toObject(),
            `Loan EMI Reverted to Scheduled: ${month}/${year} for employee ${loan.employee}. Reason: ${remarks || 'Reverted to Scheduled manually'}`
        );

        res.status(200).json({
            success: true,
            message: `EMI for ${month}/${year} reverted to Scheduled`,
            data: loan
        });
    } catch (error) {
        console.error("Revert EMI Paid Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Apply Partial EMI — deduct less than scheduled this month, defer deficit to future months
export const HandlePartialEMI = async (req, res) => {
    try {
        const { id } = req.params;
        const { month, year, partialAmount, mode, recoveryMonth, recoveryYear, remarks } = req.body;

        const loan = await Loan.findById(id);
        if (!loan) return res.status(404).json({ success: false, message: "Loan not found" });
        if (!(await guardOrgScope(req, res, loan.organizationID))) return;
        if (!['Approved', 'Disbursed'].includes(loan.status)) return res.status(400).json({ success: false, message: "Partial EMI only allowed on approved/disbursed loans" });

        const m = Number(month), y = Number(year), partial = Number(partialAmount);
        if (isNaN(partial) || partial <= 0) return res.status(400).json({ success: false, message: "Partial amount must be greater than 0" });
        if (!['next_month', 'selected_month', 'spread_equally'].includes(mode)) {
            return res.status(400).json({ success: false, message: "Invalid deferral mode" });
        }

        const scheduleIdx = loan.repaymentSchedule.findIndex(s => s.month === m && s.year === y);
        if (scheduleIdx === -1) return res.status(400).json({ success: false, message: "Month not found in schedule" });

        const entry = loan.repaymentSchedule[scheduleIdx];
        if (entry.status === 'Paid') return res.status(400).json({ success: false, message: "EMI already paid for this month" });
        if (entry.status === 'Skipped') return res.status(400).json({ success: false, message: "Cannot apply partial EMI to a skipped month" });
        if (entry.totalDeducted > 0) return res.status(400).json({ success: false, message: "A custom deduction is already configured for this month" });

        if (partial >= entry.emiAmount) {
            return res.status(400).json({ success: false, message: `Partial amount must be less than scheduled EMI (₹${entry.emiAmount})` });
        }

        const deficit = Math.round((entry.emiAmount - partial) * 100) / 100;

        // Pre-configure entry — stays Scheduled so salary calc picks up totalDeducted (partial amount)
        entry.totalDeducted = Math.round(partial * 100) / 100;
        entry.deferredAmount = deficit;
        entry.deferralMode = mode;
        entry.closingBalance = Math.max(0, Math.round((entry.openingBalance - partial) * 100) / 100);
        entry.remarks = remarks || `Partial payment ₹${partial} deducted; ₹${deficit} deferred (${mode.replace(/_/g, ' ')})`;

        // Loan-level balance updates happen via Mark Paid after salary processes the deduction

        // Helper: recalculate opening/closing balances for all Scheduled entries after a given index
        const recalcBalancesFrom = (fromIdx) => {
            let runBal = loan.repaymentSchedule[fromIdx - 1]?.closingBalance ?? loan.remainingBalance;
            for (let i = fromIdx; i < loan.repaymentSchedule.length; i++) {
                const e = loan.repaymentSchedule[i];
                if (e.status !== 'Scheduled') continue;
                e.openingBalance = Math.round(runBal * 100) / 100;
                e.closingBalance = Math.max(0, Math.round((runBal - e.emiAmount) * 100) / 100);
                runBal = e.closingBalance;
            }
        };

        if (mode === 'next_month') {
            // Add deficit to the very next Scheduled entry
            const nextIdx = loan.repaymentSchedule.findIndex((e, i) => i > scheduleIdx && e.status === 'Scheduled');
            if (nextIdx !== -1) {
                loan.repaymentSchedule[nextIdx].emiAmount = Math.round((loan.repaymentSchedule[nextIdx].emiAmount + deficit) * 100) / 100;
                recalcBalancesFrom(nextIdx);
            }

        } else if (mode === 'selected_month') {
            if (!recoveryMonth || !recoveryYear) {
                return res.status(400).json({ success: false, message: "Recovery month and year are required for selected_month mode" });
            }
            const targetIdx = loan.repaymentSchedule.findIndex(
                (e, i) => i > scheduleIdx && e.month === Number(recoveryMonth) && e.year === Number(recoveryYear) && e.status === 'Scheduled'
            );
            if (targetIdx === -1) {
                return res.status(400).json({ success: false, message: "Selected recovery month not found or already paid/skipped" });
            }
            loan.repaymentSchedule[targetIdx].emiAmount = Math.round((loan.repaymentSchedule[targetIdx].emiAmount + deficit) * 100) / 100;
            recalcBalancesFrom(targetIdx);

        } else if (mode === 'spread_equally') {
            // Distribute deficit equally across all future Scheduled months
            const futureScheduled = loan.repaymentSchedule.filter((e, i) => i > scheduleIdx && e.status === 'Scheduled');
            if (futureScheduled.length > 0) {
                const extraPerMonth = Math.round((deficit / futureScheduled.length) * 100) / 100;
                let leftover = deficit;
                let futureCount = 0;
                for (let i = scheduleIdx + 1; i < loan.repaymentSchedule.length; i++) {
                    const e = loan.repaymentSchedule[i];
                    if (e.status !== 'Scheduled') continue;
                    const isLast = futureCount === futureScheduled.length - 1;
                    const addThis = isLast ? Math.round(leftover * 100) / 100 : extraPerMonth;
                    e.emiAmount = Math.round((e.emiAmount + addThis) * 100) / 100;
                    leftover = Math.round((leftover - addThis) * 100) / 100;
                    futureCount++;
                }
                recalcBalancesFrom(scheduleIdx + 1);
            }
        }

        const actor = await resolveActorInfo(req);
        await appendModificationLog(loan, "PARTIAL_EMI", actor, [
            { field: 'partialAmount', oldValue: entry.emiAmount, newValue: partial },
            { field: 'deferredAmount', oldValue: 0, newValue: deficit },
            { field: 'deferralMode', oldValue: null, newValue: mode }
        ], remarks || `Partial EMI ₹${partial} for ${month}/${year}; ₹${deficit} deferred via ${mode}`);

        await loan.save();
        const updatedLoan = await Loan.findById(id).populate('employee', 'firstname lastname empCode');

        logAction(req, "UPDATE", "Loan", loan._id, "Loan", {}, loan.toObject(),
            `Loan Partial EMI: ₹${partial} for ${month}/${year} (₹${deficit} deferred via ${mode}), employee ${loan.employee}`
        );

        res.status(200).json({
            success: true,
            message: `Partial EMI of ₹${partial.toLocaleString()} applied; ₹${deficit.toLocaleString()} deferred (${mode.replace(/_/g, ' ')})`,
            data: updatedLoan
        });
    } catch (error) {
        console.error("Partial EMI Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Apply Extra Recovery to a specific month
export const HandleExtraRecovery = async (req, res) => {
    try {
        const { id } = req.params;
        const { month, year, extraAmount, mode, remarks } = req.body;

        const loan = await Loan.findById(id);
        if (!loan) return res.status(404).json({ success: false, message: "Loan not found" });
        if (!(await guardOrgScope(req, res, loan.organizationID))) return;
        if (!['Approved', 'Disbursed'].includes(loan.status)) return res.status(400).json({ success: false, message: "Extra recovery only allowed on approved/disbursed loans" });

        const m = Number(month), y = Number(year), extra = Number(extraAmount);
        if (!extra || extra <= 0) return res.status(400).json({ success: false, message: "Extra amount must be greater than 0" });
        if (!['reduce_tenure', 'reduce_emi', 'credit_next_month'].includes(mode)) {
            return res.status(400).json({ success: false, message: "Invalid mode" });
        }

        const scheduleIdx = loan.repaymentSchedule.findIndex(s => s.month === m && s.year === y);
        if (scheduleIdx === -1) return res.status(400).json({ success: false, message: "Month not found in schedule" });

        const entry = loan.repaymentSchedule[scheduleIdx];
        if (entry.status === 'Paid') return res.status(400).json({ success: false, message: "EMI already paid for this month" });
        if (entry.status === 'Skipped') return res.status(400).json({ success: false, message: "Cannot apply extra recovery to a skipped month" });

        if (entry.totalDeducted > 0) {
            return res.status(400).json({ success: false, message: "A custom deduction is already configured for this month" });
        }

        const normalEmi = entry.emiAmount;
        const totalDeducted = Math.round((normalEmi + extra) * 100) / 100;

        // Pre-configure entry — stays Scheduled so salary calc picks up totalDeducted
        entry.extraRecovery = extra;
        entry.extraRecoveryMode = mode;
        entry.totalDeducted = totalDeducted;
        entry.closingBalance = Math.max(0, Math.round((entry.openingBalance - totalDeducted) * 100) / 100);
        entry.remarks = remarks || `Extra recovery ₹${extra} applied (${mode})`;

        // Compute expected remaining balance after this extra recovery (actual balance updates on Mark Paid)
        const expectedRemaining = Math.max(0, Math.round((loan.remainingBalance - totalDeducted) * 100) / 100);

        if (expectedRemaining === 0) {
            // Don't set status=Completed here — wait for Mark Paid to confirm actual deduction
            // Just zero out remaining scheduled entries so schedule looks correct
            for (let i = scheduleIdx + 1; i < loan.repaymentSchedule.length; i++) {
                const e = loan.repaymentSchedule[i];
                if (e.status === 'Scheduled') {
                    e.emiAmount = 0;
                    e.closingBalance = 0;
                    e.remarks = 'Will be settled by extra recovery on Mark Paid';
                }
            }
        } else if (mode === 'reduce_tenure') {
            // Same EMI, fewer months — rebuild future schedule from current closing balance
            const normalEmiAmt = loan.emiAmount;
            let bal = expectedRemaining;
            let runMonth = entry.month + 1;
            let runYear = entry.year;
            if (runMonth > 12) { runMonth = 1; runYear++; }

            // Remove all future Scheduled entries
            loan.repaymentSchedule = loan.repaymentSchedule.filter(
                (e, i) => i <= scheduleIdx || e.status !== 'Scheduled'
            );

            // Append fresh schedule entries until balance is cleared
            while (bal > 0) {
                const emiThisMonth = Math.min(Math.round(normalEmiAmt * 100) / 100, Math.round(bal * 100) / 100);
                const closing = Math.max(0, Math.round((bal - emiThisMonth) * 100) / 100);
                loan.repaymentSchedule.push({
                    month: runMonth,
                    year: runYear,
                    openingBalance: Math.round(bal * 100) / 100,
                    emiAmount: emiThisMonth,
                    closingBalance: closing,
                    status: 'Scheduled',
                    extraRecovery: 0,
                    totalDeducted: 0,
                    remarks: ''
                });
                bal = closing;
                runMonth++;
                if (runMonth > 12) { runMonth = 1; runYear++; }
            }

        } else if (mode === 'reduce_emi') {
            // Same number of remaining scheduled months, lower EMI
            const futureScheduled = loan.repaymentSchedule
                .slice(scheduleIdx + 1)
                .filter(e => e.status === 'Scheduled');
            const remainingCount = futureScheduled.length;

            if (remainingCount > 0) {
                const newEmi = Math.round((expectedRemaining / remainingCount) * 100) / 100;
                let bal = expectedRemaining;
                let futureIdx = 0;

                for (let i = scheduleIdx + 1; i < loan.repaymentSchedule.length; i++) {
                    const e = loan.repaymentSchedule[i];
                    if (e.status !== 'Scheduled') continue;
                    const isLast = futureIdx === remainingCount - 1;
                    const emiThisMonth = isLast ? Math.round(bal * 100) / 100 : newEmi;
                    const closing = Math.max(0, Math.round((bal - emiThisMonth) * 100) / 100);
                    e.openingBalance = Math.round(bal * 100) / 100;
                    e.emiAmount = emiThisMonth;
                    e.closingBalance = closing;
                    bal = closing;
                    futureIdx++;
                }
                loan.emiAmount = newEmi;
            }

        } else if (mode === 'credit_next_month') {
            // Reduce next month(s) EMI by credit amount, recalculate balances
            let creditRemaining = extra;
            let bal = expectedRemaining;

            for (let i = scheduleIdx + 1; i < loan.repaymentSchedule.length; i++) {
                const e = loan.repaymentSchedule[i];
                if (e.status !== 'Scheduled') continue;

                if (creditRemaining > 0) {
                    const reduction = Math.min(creditRemaining, e.emiAmount);
                    e.emiAmount = Math.max(0, Math.round((e.emiAmount - reduction) * 100) / 100);
                    creditRemaining = Math.round((creditRemaining - reduction) * 100) / 100;
                }

                e.openingBalance = Math.round(bal * 100) / 100;
                e.closingBalance = Math.max(0, Math.round((bal - e.emiAmount) * 100) / 100);
                bal = e.closingBalance;
            }
        }

        const actor = await resolveActorInfo(req);
        await appendModificationLog(loan, "EXTRA_RECOVERY", actor, [
            { field: 'extraRecovery', oldValue: 0, newValue: extra },
            { field: 'mode', oldValue: null, newValue: mode }
        ], remarks || `Extra recovery ₹${extra} for ${month}/${year} (${mode})`);

        await loan.save();
        const updatedLoan = await Loan.findById(id).populate('employee', 'firstname lastname empCode');

        logAction(req, "UPDATE", "Loan", loan._id, "Loan", {}, loan.toObject(),
            `Loan Extra Recovery: ₹${extra} for ${month}/${year} (${mode}), employee ${loan.employee}`
        );

        res.status(200).json({
            success: true,
            message: `Extra recovery of ₹${extra.toLocaleString()} applied (${mode.replace(/_/g, ' ')})`,
            data: updatedLoan
        });
    } catch (error) {
        console.error("Extra Recovery Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Toggle Pause/Resume for a loan
export const HandleToggleLoanPause = async (req, res) => {
    try {
        const { id } = req.params;
        const { remarks } = req.body;
        const loan = await Loan.findById(id);
        if (!loan) return res.status(404).json({ success: false, message: "Loan not found" });
        if (!(await guardOrgScope(req, res, loan.organizationID))) return;

        if (!['Approved', 'Disbursed'].includes(loan.status)) {
            return res.status(400).json({ success: false, message: `Cannot pause/resume a loan with status ${loan.status}` });
        }

        const prevPaused = loan.isPaused;
        loan.isPaused = !loan.isPaused;

        const actor = await resolveActorInfo(req);
        await appendModificationLog(loan, loan.isPaused ? "PAUSE" : "RESUME", actor,
            [{ field: 'isPaused', oldValue: prevPaused, newValue: loan.isPaused }],
            remarks || `Loan ${loan.isPaused ? 'paused' : 'resumed'} by ${actor.name}`
        );

        await loan.save();

        logAction(req, "UPDATE", "Loan", loan._id, "Loan", {}, loan.toObject(),
            `Loan ${loan.isPaused ? 'Paused' : 'Resumed'} for employee ${loan.employee}`
        );

        res.status(200).json({
            success: true,
            message: `Loan ${loan.isPaused ? 'Paused' : 'Resumed'} successfully`,
            data: loan
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Disburse a loan — mark amount as physically disbursed
export const HandleDisburseLoan = async (req, res) => {
    try {
        const { id } = req.params;
        const { disbursedAmount, disbursementDate, disbursementMode, remarks } = req.body;

        const loan = await Loan.findById(id);
        if (!loan) return res.status(404).json({ success: false, message: "Loan not found" });
        if (!(await guardOrgScope(req, res, loan.organizationID))) return;

        if (!['Approved'].includes(loan.status)) {
            return res.status(400).json({ success: false, message: "Only Approved loans can be disbursed" });
        }

        const actor = await resolveActorInfo(req);
        const amount = disbursedAmount !== undefined ? Number(disbursedAmount) : loan.loanAmount;
        const date = disbursementDate ? new Date(disbursementDate) : new Date();

        loan.disbursedAmount = amount;
        loan.disbursementDate = date;
        loan.disbursementMode = disbursementMode || null;
        loan.status = 'Disbursed';

        await appendModificationLog(loan, "DISBURSE", actor, [
            { field: 'disbursedAmount', oldValue: null, newValue: amount },
            { field: 'disbursementDate', oldValue: null, newValue: date },
            { field: 'status', oldValue: 'Approved', newValue: 'Disbursed' }
        ], remarks || `Loan disbursed: ₹${amount.toLocaleString()} on ${date.toLocaleDateString()}`);

        await loan.save();

        logAction(req, "DISBURSE", "Loan", loan._id, "Loan", {}, loan.toObject(),
            `Loan Disbursed: ₹${amount} for employee ${loan.employee} on ${date.toISOString()}`
        );

        const updatedLoan = await Loan.findById(id).populate('employee', 'firstname lastname empCode');

        res.status(200).json({
            success: true,
            message: `Loan disbursed: ₹${amount.toLocaleString()}`,
            data: updatedLoan
        });
    } catch (error) {
        console.error("Disburse Loan Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Employee: Cancel own pending loan application
export const HandleCancelLoan = async (req, res) => {
    try {
        const { id } = req.params;
        const { reason } = req.body;

        const loan = await Loan.findById(id);
        if (!loan) return res.status(404).json({ success: false, message: "Loan not found" });

        // Only the employee who applied can cancel
        if (loan.employee.toString() !== req.EMid.toString()) {
            return res.status(403).json({ success: false, message: "You can only cancel your own loan applications" });
        }

        if (!['Pending', 'Under Review'].includes(loan.status)) {
            return res.status(400).json({ success: false, message: `Cannot cancel a loan with status ${loan.status}` });
        }

        const actor = await resolveActorInfo(req);
        const oldStatus = loan.status;
        loan.status = 'Rejected';
        loan.rejectionReason = reason || 'Cancelled by employee';
        loan.rejectedBy = actor;
        loan.rejectionDate = new Date();

        await appendModificationLog(loan, "EMPLOYEE_CANCEL", actor,
            [{ field: 'status', oldValue: oldStatus, newValue: 'Rejected' }],
            loan.rejectionReason
        );

        await loan.save();

        logAction(req, "CANCEL", "Loan", loan._id, "Loan", {}, loan.toObject(),
            `Loan cancelled by employee: ₹${loan.loanAmount}`
        );

        res.status(200).json({ success: true, message: "Loan application cancelled successfully", data: loan });
    } catch (error) {
        console.error("Cancel Loan Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Foreclose a loan — pay off remaining balance in one shot
export const HandleForecloseLoan = async (req, res) => {
    try {
        const { id } = req.params;
        const { foreclosureAmount, paymentMode, remarks } = req.body;

        const loan = await Loan.findById(id);
        if (!loan) return res.status(404).json({ success: false, message: "Loan not found" });

        if (!['Approved', 'Disbursed'].includes(loan.status)) {
            return res.status(400).json({ success: false, message: `Cannot foreclose a loan with status ${loan.status}` });
        }

        if (!req.AdminId && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedIds = [...(await resolveScopedOrgIds(req))];
            if (!loan.organizationID || !allowedIds.includes(loan.organizationID.toString())) {
                return res.status(403).json({ success: false, message: "Not authorized for this loan" });
            }
        }

        const actor = await resolveActorInfo(req);
        const amount = foreclosureAmount !== undefined ? Number(foreclosureAmount) : loan.remainingBalance;

        if (amount <= 0) {
            return res.status(400).json({ success: false, message: "Foreclosure amount must be greater than 0" });
        }

        const oldBalance = loan.remainingBalance;

        // Mark all remaining Scheduled entries as settled
        let isFirst = true;
        for (const entry of loan.repaymentSchedule) {
            if (entry.status === 'Scheduled') {
                entry.status = 'Paid';
                if (isFirst) {
                    entry.totalDeducted = Math.round(amount * 100) / 100;
                    entry.remarks = `Foreclosure: ₹${amount.toLocaleString()} via ${paymentMode || 'payment'}`;
                    isFirst = false;
                } else {
                    entry.totalDeducted = 0;
                    entry.emiAmount = 0;
                    entry.closingBalance = 0;
                    entry.remarks = 'Settled by foreclosure';
                }
            }
        }

        loan.paidAmount = Math.round((loan.paidAmount + amount) * 100) / 100;
        loan.remainingBalance = 0;
        loan.status = 'Completed';
        loan.foreclosureDate = new Date();
        loan.foreclosureAmount = amount;
        loan.foreclosureMode = paymentMode || null;

        await appendModificationLog(loan, "FORECLOSE", actor, [
            { field: 'remainingBalance', oldValue: oldBalance, newValue: 0 },
            { field: 'status', oldValue: loan.status, newValue: 'Completed' },
            { field: 'foreclosureAmount', oldValue: null, newValue: amount }
        ], remarks || `Loan foreclosed: ₹${amount.toLocaleString()} paid via ${paymentMode || 'payment'}`);

        await loan.save();

        logAction(req, "FORECLOSE", "Loan", loan._id, "Loan", {}, loan.toObject(),
            `Loan Foreclosed: ₹${amount} for employee ${loan.employee}`
        );

        const updatedLoan = await Loan.findById(id).populate('employee', 'firstname lastname empCode');

        res.status(200).json({
            success: true,
            message: `Loan foreclosed successfully. ₹${amount.toLocaleString()} settled.`,
            data: updatedLoan
        });
    } catch (error) {
        console.error("Foreclose Loan Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Check loan eligibility for an employee
export const HandleCheckEligibility = async (req, res) => {
    try {
        const { employeeId } = req.params;

        const employee = await Employee.findById(employeeId)
            .select('firstname lastname empCode status joiningDate organizationID');
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });

        if (!req.AdminId && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedIds = [...(await resolveScopedOrgIds(req))];
            if (!employee.organizationID || !allowedIds.includes(employee.organizationID.toString())) {
                return res.status(403).json({ success: false, message: "Not authorized for this employee" });
            }
        }

        const reasons = [];
        const MIN_MONTHS = 3;
        const MAX_ACTIVE_LOANS = 2;

        // Rule 1: Employee must be active
        if (employee.status !== 'Active') {
            reasons.push("Employee is not active");
        }

        // Rule 2: Probation check — at least 3 months since joining
        let monthsSinceJoining = null;
        let probationPassed = true;
        if (employee.joiningDate) {
            const now = new Date();
            const joined = new Date(employee.joiningDate);
            monthsSinceJoining = (now.getFullYear() - joined.getFullYear()) * 12 + (now.getMonth() - joined.getMonth());
            if (monthsSinceJoining < MIN_MONTHS) {
                probationPassed = false;
                reasons.push(`Probation period not completed (${monthsSinceJoining}/${MIN_MONTHS} months served)`);
            }
        }

        // Rule 3: Max active loans check
        const activeLoans = await Loan.find({
            employee: employeeId,
            status: { $in: ['Pending', 'Under Review', 'Approved', 'Disbursed'] }
        }).select('loanAmount status loanType remainingBalance');

        if (activeLoans.length >= MAX_ACTIVE_LOANS) {
            reasons.push(`Maximum active loan limit reached (${activeLoans.length}/${MAX_ACTIVE_LOANS})`);
        }

        res.status(200).json({
            success: true,
            data: {
                eligible: reasons.length === 0,
                reasons,
                activeLoansCount: activeLoans.length,
                maxActiveLoans: MAX_ACTIVE_LOANS,
                probationPassed,
                joiningDate: employee.joiningDate,
                monthsSinceJoining,
                minMonthsRequired: MIN_MONTHS,
                activeLoans: activeLoans.map(l => ({
                    loanAmount: l.loanAmount,
                    status: l.status,
                    loanType: l.loanType,
                    remainingBalance: l.remainingBalance
                }))
            }
        });
    } catch (error) {
        console.error("Eligibility Check Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Get loan statement data (for PDF generation on frontend)
export const HandleGetLoanStatement = async (req, res) => {
    try {
        const { id } = req.params;

        const loan = await Loan.findById(id)
            .populate('employee', 'firstname lastname empCode joiningDate contactnumber bankAccountNumber bankName department costCenter')
            .populate('organizationID', 'name OrganizationURL');

        if (!loan) return res.status(404).json({ success: false, message: "Loan not found" });

        if (!req.AdminId && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedIds = [...(await resolveScopedOrgIds(req))];
            const orgId = loan.organizationID?._id?.toString() || loan.organizationID?.toString();
            if (!orgId || !allowedIds.includes(orgId)) {
                return res.status(403).json({ success: false, message: "Not authorized for this loan" });
            }
        }

        const totalPaid = loan.repaymentSchedule
            .filter(e => e.status === 'Paid')
            .reduce((sum, e) => sum + (e.totalDeducted || e.emiAmount || 0), 0);

        const totalInterestPaid = loan.repaymentSchedule
            .filter(e => e.status === 'Paid')
            .reduce((sum, e) => sum + (e.interestAmount || 0), 0);

        const upcomingEMIs = loan.repaymentSchedule.filter(e => e.status === 'Scheduled').length;

        // PII_SECURITY_HARDENING_PLAN.md Workstream A Phase 2 — this route is gated to
        // HR/Admin/Manager only (no self-view branch), the loan approver viewing an
        // applicant's bank details from Category C. maskResponseData handles a hydrated
        // Mongoose doc with a populated sub-document via .toObject() internally (verified
        // against SalaryCalculation's identical shape in step 3). ABAC (department/cost-center)
        // layered on top — salary-band is NOT applied here, a loan's principal/balance is a
        // different concept than the salary figures that mechanism targets.
        const maskingContext = await resolveMaskingContext(req);
        const maskedLoan = maskResponseData(loan, resolveMaskedFieldsForEmployee(maskingContext, loan.employee));

        res.status(200).json({
            success: true,
            data: {
                loan: maskedLoan,
                summary: {
                    totalPaid: Math.round(totalPaid * 100) / 100,
                    totalInterestPaid: Math.round(totalInterestPaid * 100) / 100,
                    totalPrincipalPaid: Math.round((totalPaid - totalInterestPaid) * 100) / 100,
                    upcomingEMIs,
                    remainingBalance: loan.remainingBalance,
                    completionPct: loan.tenureMonths > 0
                        ? Math.round((loan.paidInstallments / loan.tenureMonths) * 1000) / 10
                        : 0,
                    generatedAt: new Date()
                }
            }
        });
    } catch (error) {
        console.error("Loan Statement Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Update a loan
export const HandleUpdateLoan = async (req, res) => {
    try {
        const { id } = req.params;
        const { loanAmount, tenureMonths, startDate, recoveryStart, description, paidInstallments, interestRate } = req.body;

        const loan = await Loan.findById(id);
        if (!loan) return res.status(404).json({ success: false, message: "Loan not found" });
        if (!(await guardOrgScope(req, res, loan.organizationID))) return;

        if (['Disbursed', 'Completed', 'Rejected'].includes(loan.status)) {
            return res.status(400).json({ success: false, message: `Cannot edit a loan with status ${loan.status}` });
        }

        const originalLoan = loan.toObject();

        // Update fields if provided
        if (loanAmount !== undefined) loan.loanAmount = Number(loanAmount);
        if (tenureMonths !== undefined) loan.tenureMonths = Number(tenureMonths);
        if (startDate !== undefined) loan.startDate = startDate;
        // Same field-by-field fallback as HandleCreateLoan — an unconditional overwrite here
        // would null out recoveryStart whenever the edit form's selectors are left on "auto"
        // (which submits {month:'', year:''}), silently discarding a previously-set custom
        // recovery-start on unrelated edits.
        if (recoveryStart !== undefined) {
            const effectiveStartDate = startDate !== undefined ? startDate : loan.startDate;
            loan.recoveryStart = {
                month: recoveryStart?.month || effectiveStartDate.month,
                year: recoveryStart?.year || effectiveStartDate.year
            };
        }
        if (description !== undefined) loan.description = description;
        if (paidInstallments !== undefined) loan.paidInstallments = Math.min(Number(paidInstallments), loan.tenureMonths);
        if (interestRate !== undefined) loan.interestRate = Number(interestRate);

        // Recalculate EMI and schedule
        const rate = loan.interestRate || 0;
        const monthlyRate = rate / 100 / 12;
        if (monthlyRate > 0) {
            loan.emiAmount = Math.round(
                (loan.loanAmount * monthlyRate * Math.pow(1 + monthlyRate, loan.tenureMonths)) /
                (Math.pow(1 + monthlyRate, loan.tenureMonths) - 1) * 100
            ) / 100;
        } else {
            loan.emiAmount = Math.round((loan.loanAmount / loan.tenureMonths) * 100) / 100;
        }

        const alreadyPaid = loan.paidInstallments;

        // Preserve actual paid amounts from history rather than recalculating
        const paidEntries = (originalLoan.repaymentSchedule || []).filter(e => e.status === 'Paid' || e.status === 'Skipped');
        const actualPaidAmount = paidEntries
            .filter(e => e.status === 'Paid')
            .reduce((sum, e) => sum + (e.totalDeducted || e.emiAmount || 0), 0);

        loan.paidAmount = Math.round(actualPaidAmount * 100) / 100;
        loan.remainingBalance = Math.max(Math.round((loan.loanAmount - loan.paidAmount) * 100) / 100, 0);

        if (loan.remainingBalance === 0) {
            loan.status = 'Completed';
        } else if (loan.status === 'Completed' && loan.remainingBalance > 0) {
            loan.status = 'Approved';
        }

        // Regenerate only future Scheduled entries; keep Paid/Skipped history intact
        const scheduleStart = loan.recoveryStart?.month ? loan.recoveryStart : loan.startDate;
        const freshSchedule = generateRepaymentSchedule(
            loan.loanAmount,
            loan.tenureMonths,
            loan.emiAmount,
            scheduleStart,
            alreadyPaid,
            rate
        );

        // Replace: keep historical entries (Paid/Skipped), use freshSchedule for Scheduled slots
        loan.repaymentSchedule = [
            ...paidEntries,
            ...freshSchedule.filter(e => e.status === 'Scheduled')
        ];

        const actor = await resolveActorInfo(req);
        const changes = [];
        if (loanAmount !== undefined && Number(loanAmount) !== originalLoan.loanAmount) {
            changes.push({ field: 'loanAmount', oldValue: originalLoan.loanAmount, newValue: Number(loanAmount) });
        }
        if (tenureMonths !== undefined && Number(tenureMonths) !== originalLoan.tenureMonths) {
            changes.push({ field: 'tenureMonths', oldValue: originalLoan.tenureMonths, newValue: Number(tenureMonths) });
        }
        if (paidInstallments !== undefined && Number(paidInstallments) !== originalLoan.paidInstallments) {
            changes.push({ field: 'paidInstallments', oldValue: originalLoan.paidInstallments, newValue: Number(paidInstallments) });
        }
        if (interestRate !== undefined && Number(interestRate) !== (originalLoan.interestRate || 0)) {
            changes.push({ field: 'interestRate', oldValue: originalLoan.interestRate || 0, newValue: Number(interestRate) });
        }

        await appendModificationLog(loan, "UPDATE", actor, changes, "Loan details updated");

        await loan.save();

        const updatedLoan = await Loan.findById(loan._id).populate('employee', 'firstname lastname empCode');

        logAction(req, "UPDATE", "Loan", loan._id, "Loan", {}, loan.toObject(),
            `Loan Updated for employee ${loan.employee}`
        );

        res.status(200).json({
            success: true,
            message: "Loan updated successfully",
            data: updatedLoan
        });
    } catch (error) {
        console.error("Update Loan Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};


