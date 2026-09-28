import { LeavePlan } from "../models/LeavePlan.model.js"
import { LeavePlanAssignmentRule } from "../models/LeavePlanAssignmentRule.model.js"
import { Employee } from "../models/Employee.model.js"
import { Admin } from "../models/Admin.model.js"
import { HumanResources } from "../models/HR.model.js"
import { logAction } from "../utils/logger.js"
import { previewPlanAssignments, resolveLeavePlanForEmployee } from "../utils/leavePlanResolver.js"
import { fetchDescendantOrganizationIds } from "../utils/hierarchy.js"
import { fillDeputedHostFields } from "../utils/deputationVisibility.js"

// Resolve the acting user's display name + type. Works for both Admin and HR
// so audit fields (createdByName, updatedByName) always have a human name.
const resolveActor = async (req) => {
    if (req.AdminId) {
        const a = await Admin.findById(req.AdminId).select("firstname lastname email").lean()
        const name = a ? `${a.firstname || ""} ${a.lastname || ""}`.trim() || a.email || "Admin" : "Admin"
        return { id: null, type: "Admin", name }
    }
    if (req.HRid) {
        const h = await HumanResources.findById(req.HRid).select("firstname lastname email").lean()
        const name = h ? `${h.firstname || ""} ${h.lastname || ""}`.trim() || h.email || "HR" : "HR"
        return { id: req.HRid, type: "HumanResources", name }
    }
    return { id: null, type: "HumanResources", name: req.Role || "System" }
}

const resolveOrgID = (req, fallback) => {
    if (req.Role === "Admin") return req.body?.organizationID || req.query?.organizationID || fallback || null
    return req.ORGID || null
}

// Every single-record/mutation handler in this file used to do a hard exact-org-match
// (`targetOrgID === req.ORGID`) while HandleListLeavePlans correctly rolls up descendant
// orgs — a real gate-mismatch bug: a Group/parent-org HR legitimately sees a child org's
// plan in the list, then gets a confusing 403 the moment they try to open/edit/act on it.
// This helper makes every handler below consistent with the list's own hierarchy-aware scope.
const isOrgInScope = async (req, targetOrgID) => {
    if (req.Role === "Admin") return true
    if (!targetOrgID) return false
    const target = targetOrgID.toString()
    if (target === req.ORGID?.toString()) return true
    const descendants = await fetchDescendantOrganizationIds(req.ORGID)
    return descendants.includes(target)
}

// ─────────────────────────────────────────── Plan CRUD ───

export const HandleCreateLeavePlan = async (req, res) => {
    try {
        const { name, description, leaveTypes, isDefault, organizationID: bodyOrgID } = req.body
        if (!name) return res.status(400).json({ success: false, message: "Plan name is required" })

        const orgID = resolveOrgID(req, bodyOrgID)
        if (!orgID) return res.status(400).json({ success: false, message: "Organization ID is required" })

        const dup = await LeavePlan.findOne({ organizationID: orgID, name: name.trim() })
        if (dup) return res.status(400).json({ success: false, message: "A plan with this name already exists in this organization" })

        // If marking as default, unset existing defaults in this org
        if (isDefault) {
            await LeavePlan.updateMany({ organizationID: orgID, isDefault: true }, { $set: { isDefault: false } })
        }

        const actor = await resolveActor(req)
        const plan = await LeavePlan.create({
            name: name.trim(),
            description: description || "",
            organizationID: orgID,
            leaveTypes: Array.isArray(leaveTypes) ? leaveTypes : [],
            isDefault: !!isDefault,
            isActive: true,
            createdBy: actor.id,
            createdByType: actor.type,
            createdByName: actor.name,
        })

        logAction(req, "CREATE", "Leave", plan._id, "LeavePlan", null, plan.toObject(), `Leave Plan Created: ${plan.name}`)
        return res.status(201).json({ success: true, message: "Leave plan created", data: plan, type: "CreateLeavePlan" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleListLeavePlans = async (req, res) => {
    try {
        const orgID = resolveOrgID(req)
        const query = {}
        if (req.Role === "Admin") {
            if (orgID) query.organizationID = orgID
        } else {
            if (!orgID) return res.status(400).json({ success: false, message: "Organization ID is required" })
            // Hierarchy: HR in a parent org sees own + descendant orgs' plans (so they can manage tree-wide)
            const descendants = await fetchDescendantOrganizationIds(orgID)
            const visibleOrgs = [orgID, ...descendants]
            query.organizationID = { $in: visibleOrgs }
        }

        const plans = await LeavePlan.find(query)
            .populate("leaveTypes.leaveTypeID", "name maxDays carryForward isPaid isCompOff allocationMode")
            .populate("createdBy", "firstname lastname email role")
            .populate("updatedBy", "firstname lastname email role")
            .populate("organizationID", "name")
            .sort({ isDefault: -1, name: 1 })

        // Annotate cross-org plans (so frontend can show a "from parent group" badge if needed)
        const ownOrgID = req.ORGID?.toString?.()
        const annotated = plans.map(p => {
            const obj = p.toObject()
            obj.isOwnOrg = !ownOrgID || obj.organizationID?._id?.toString() === ownOrgID
            return obj
        })

        return res.status(200).json({ success: true, message: "Leave plans retrieved", data: annotated, type: "ListLeavePlans" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleGetLeavePlan = async (req, res) => {
    try {
        const { planID } = req.params
        const plan = await LeavePlan.findById(planID)
            .populate("leaveTypes.leaveTypeID")
            .populate("createdBy", "firstname lastname email role")
            .populate("updatedBy", "firstname lastname email role")
        if (!plan) return res.status(404).json({ success: false, message: "Leave plan not found" })
        if (!await isOrgInScope(req, plan.organizationID)) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }
        return res.status(200).json({ success: true, data: plan, type: "GetLeavePlan" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleUpdateLeavePlan = async (req, res) => {
    try {
        const { planID } = req.params
        const { name, description, leaveTypes, isDefault, isActive } = req.body
        const plan = await LeavePlan.findById(planID)
        if (!plan) return res.status(404).json({ success: false, message: "Leave plan not found" })
        if (!await isOrgInScope(req, plan.organizationID)) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }

        const before = plan.toObject()

        if (name !== undefined) {
            const trimmed = name.trim()
            if (trimmed !== plan.name) {
                const dup = await LeavePlan.findOne({ organizationID: plan.organizationID, name: trimmed, _id: { $ne: plan._id } })
                if (dup) return res.status(400).json({ success: false, message: "A plan with this name already exists" })
                plan.name = trimmed
            }
        }
        if (description !== undefined) plan.description = description
        if (Array.isArray(leaveTypes)) plan.leaveTypes = leaveTypes
        if (typeof isActive === "boolean") plan.isActive = isActive

        if (typeof isDefault === "boolean" && isDefault && !plan.isDefault) {
            await LeavePlan.updateMany({ organizationID: plan.organizationID, isDefault: true, _id: { $ne: plan._id } }, { $set: { isDefault: false } })
            plan.isDefault = true
        } else if (typeof isDefault === "boolean") {
            plan.isDefault = isDefault
        }

        const actor = await resolveActor(req)
        plan.updatedBy = actor.id
        plan.updatedByType = actor.type
        plan.updatedByName = actor.name
        await plan.save()

        logAction(req, "UPDATE", "Leave", plan._id, "LeavePlan", before, plan.toObject(), `Leave Plan Updated: ${plan.name}`)
        return res.status(200).json({ success: true, message: "Leave plan updated", data: plan, type: "UpdateLeavePlan" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleDeleteLeavePlan = async (req, res) => {
    try {
        const { planID } = req.params
        const plan = await LeavePlan.findById(planID)
        if (!plan) return res.status(404).json({ success: false, message: "Leave plan not found" })
        if (!await isOrgInScope(req, plan.organizationID)) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }

        // Refuse delete if any employee or rule references this plan
        const empCount = await Employee.countDocuments({ leavePlanID: plan._id })
        if (empCount > 0) {
            return res.status(400).json({ success: false, message: `Cannot delete: ${empCount} employee(s) currently assigned to this plan. Re-assign them first.` })
        }
        const ruleCount = await LeavePlanAssignmentRule.countDocuments({ planID: plan._id })
        if (ruleCount > 0) {
            return res.status(400).json({ success: false, message: `Cannot delete: ${ruleCount} assignment rule(s) reference this plan. Delete those first.` })
        }

        const before = plan.toObject()
        await plan.deleteOne()
        logAction(req, "DELETE", "Leave", plan._id, "LeavePlan", before, null, `Leave Plan Deleted: ${plan.name}`)
        return res.status(200).json({ success: true, message: "Leave plan deleted", type: "DeleteLeavePlan" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// ─────────────────────────────────────────── Assignment Rule CRUD ───

export const HandleCreateAssignmentRule = async (req, res) => {
    try {
        const { planID, name, priority, conditions, organizationID: bodyOrgID } = req.body
        if (!planID) return res.status(400).json({ success: false, message: "planID is required" })

        const plan = await LeavePlan.findById(planID)
        if (!plan) return res.status(404).json({ success: false, message: "Plan not found" })

        const orgID = resolveOrgID(req, bodyOrgID || plan.organizationID)
        if (!orgID) return res.status(400).json({ success: false, message: "Organization ID is required" })
        if (!await isOrgInScope(req, plan.organizationID)) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }

        const actor = await resolveActor(req)
        const rule = await LeavePlanAssignmentRule.create({
            planID,
            organizationID: orgID,
            name: name || "",
            priority: priority ?? 100,
            conditions: Array.isArray(conditions) ? conditions : [],
            isActive: true,
            createdBy: actor.id,
            createdByType: actor.type,
            createdByName: actor.name,
        })

        logAction(req, "CREATE", "Leave", rule._id, "LeavePlanAssignmentRule", null, rule.toObject(), `Assignment Rule Created for Plan: ${plan.name}`)
        return res.status(201).json({ success: true, message: "Assignment rule created", data: rule, type: "CreateAssignmentRule" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleListAssignmentRules = async (req, res) => {
    try {
        const orgID = resolveOrgID(req)
        const { planID } = req.query

        const query = {}
        if (req.Role === "Admin") {
            if (orgID) query.organizationID = orgID
        } else {
            if (!orgID) return res.status(400).json({ success: false, message: "Organization ID is required" })
            query.organizationID = orgID
        }
        if (planID) query.planID = planID

        const rules = await LeavePlanAssignmentRule.find(query)
            .populate("planID", "name isDefault isActive")
            .sort({ priority: 1, createdAt: 1 })
        return res.status(200).json({ success: true, data: rules, type: "ListAssignmentRules" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleUpdateAssignmentRule = async (req, res) => {
    try {
        const { ruleID } = req.params
        const rule = await LeavePlanAssignmentRule.findById(ruleID)
        if (!rule) return res.status(404).json({ success: false, message: "Assignment rule not found" })
        if (!await isOrgInScope(req, rule.organizationID)) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }

        const before = rule.toObject()
        const { name, priority, conditions, isActive, planID } = req.body
        if (name !== undefined) rule.name = name
        if (typeof priority === "number") rule.priority = priority
        if (Array.isArray(conditions)) rule.conditions = conditions
        if (typeof isActive === "boolean") rule.isActive = isActive
        if (planID) {
            const newPlan = await LeavePlan.findById(planID)
            if (!newPlan) return res.status(404).json({ success: false, message: "New plan not found" })
            if (newPlan.organizationID.toString() !== rule.organizationID.toString()) {
                return res.status(400).json({ success: false, message: "Plan and rule must belong to the same organization" })
            }
            rule.planID = planID
        }
        const actor = await resolveActor(req)
        rule.updatedBy = actor.id
        rule.updatedByType = actor.type
        rule.updatedByName = actor.name
        await rule.save()

        logAction(req, "UPDATE", "Leave", rule._id, "LeavePlanAssignmentRule", before, rule.toObject(), `Assignment Rule Updated`)
        return res.status(200).json({ success: true, data: rule, type: "UpdateAssignmentRule" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleDeleteAssignmentRule = async (req, res) => {
    try {
        const { ruleID } = req.params
        const rule = await LeavePlanAssignmentRule.findById(ruleID)
        if (!rule) return res.status(404).json({ success: false, message: "Assignment rule not found" })
        if (!await isOrgInScope(req, rule.organizationID)) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }
        const before = rule.toObject()
        await rule.deleteOne()
        logAction(req, "DELETE", "Leave", rule._id, "LeavePlanAssignmentRule", before, null, `Assignment Rule Deleted`)
        return res.status(200).json({ success: true, message: "Assignment rule deleted", type: "DeleteAssignmentRule" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// ─────────────────────────────────────────── Preview & Apply ───

// Preview — runs all rules over current employees and returns the proposed
// assignment map. NEVER writes. Frontend calls this before showing the
// "120 employees → Plan A, 35 → Plan B, 12 unmatched" confirmation screen.
export const HandlePreviewAssignments = async (req, res) => {
    try {
        const orgID = resolveOrgID(req)
        if (!orgID) return res.status(400).json({ success: false, message: "Organization ID is required" })
        if (!await isOrgInScope(req, orgID)) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }

        const employees = await Employee
            .find({ organizationID: orgID, status: "Active" })
            .select("_id firstname lastname empCode designation jobGrade department leavePlanID employmentType")
            .populate("designation", "name")
            .populate("jobGrade", "name")
            .populate("department", "name")
            .lean()
        await fillDeputedHostFields(employees)

        const result = await previewPlanAssignments(employees, orgID)

        // Enrich planCounts with plan names + a small sample of employees
        const plans = await LeavePlan.find({ _id: { $in: Object.keys(result.planCounts) } }).select("name").lean()
        const planNameMap = Object.fromEntries(plans.map(p => [p._id.toString(), p.name]))

        const empMap = Object.fromEntries(employees.map(e => [e._id.toString(), e]))
        const samplesByPlan = {}
        for (const a of result.assignments) {
            if (!a.proposedPlanID) continue
            const key = a.proposedPlanID.toString()
            if (!samplesByPlan[key]) samplesByPlan[key] = []
            if (samplesByPlan[key].length < 5) samplesByPlan[key].push(empMap[a.employeeID.toString()])
        }

        const breakdown = Object.entries(result.planCounts).map(([planID, count]) => ({
            planID,
            planName: planNameMap[planID] || "(unknown)",
            count,
            sampleEmployees: samplesByPlan[planID] || []
        }))

        return res.status(200).json({
            success: true,
            data: {
                breakdown,
                unmatched: {
                    count: result.unmatchedEmployeeIDs.length,
                    sampleEmployees: result.unmatchedEmployeeIDs.slice(0, 10).map(id => empMap[id.toString()])
                },
                totalEmployees: employees.length,
                assignments: result.assignments
            },
            type: "PreviewAssignments"
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// Apply — commits the previewed assignments. Caller must POST the same
// `assignments` array back so we know exactly what the admin saw and approved.
export const HandleApplyAssignments = async (req, res) => {
    try {
        const { assignments, organizationID: bodyOrgID } = req.body
        if (!Array.isArray(assignments) || assignments.length === 0) {
            return res.status(400).json({ success: false, message: "assignments array is required" })
        }
        const orgID = resolveOrgID(req, bodyOrgID)
        if (!orgID) return res.status(400).json({ success: false, message: "Organization ID is required" })
        if (!await isOrgInScope(req, orgID)) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }

        let updated = 0
        let unchanged = 0
        const errors = []

        for (const a of assignments) {
            try {
                const emp = await Employee.findOne({ _id: a.employeeID, organizationID: orgID })
                if (!emp) { errors.push({ employeeID: a.employeeID, reason: "not found in org" }); continue }
                const currentID = emp.leavePlanID?.toString() || null
                const proposedID = a.proposedPlanID ? a.proposedPlanID.toString() : null
                if (currentID === proposedID) { unchanged++; continue }
                emp.leavePlanID = proposedID || null
                await emp.save()
                updated++
            } catch (e) {
                errors.push({ employeeID: a.employeeID, reason: e.message })
            }
        }

        logAction(req, "BULK_UPDATE", "Leave", null, "LeavePlanAssignment", null, { orgID, updated, unchanged, errors: errors.length }, `Bulk plan assignment: ${updated} updated, ${unchanged} unchanged, ${errors.length} errors`)
        return res.status(200).json({ success: true, message: "Assignments applied", data: { updated, unchanged, errors }, type: "ApplyAssignments" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// Manually set or clear an employee's plan assignment. Bypasses rules entirely
// for one-off overrides (e.g. exception cases that don't fit any rule).
// Pass `planID: null` to remove plan and revert to legacy "all leave types" behavior.
export const HandleAssignPlanToEmployee = async (req, res) => {
    try {
        const { employeeID } = req.params
        const { planID } = req.body
        if (!employeeID) return res.status(400).json({ success: false, message: "employeeID is required" })

        const emp = await Employee.findById(employeeID)
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" })
        if (!await isOrgInScope(req, emp.organizationID)) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }

        if (planID) {
            const plan = await LeavePlan.findById(planID)
            if (!plan) return res.status(404).json({ success: false, message: "Plan not found" })
            if (!plan.isActive) return res.status(400).json({ success: false, message: "Cannot assign an inactive plan" })
            if (req.Role !== "Admin" && plan.organizationID?.toString() !== emp.organizationID?.toString()) {
                return res.status(400).json({ success: false, message: "Plan and employee must belong to the same organization" })
            }
        }

        const before = { leavePlanID: emp.leavePlanID }
        emp.leavePlanID = planID || null
        await emp.save()

        logAction(req, "UPDATE", "Employee", emp._id, "Employee", before, { leavePlanID: emp.leavePlanID }, `Leave plan ${planID ? "assigned" : "cleared"} for employee ${emp.empCode || emp._id}`)
        return res.status(200).json({ success: true, message: planID ? "Plan assigned" : "Plan cleared", data: { employeeID: emp._id, leavePlanID: emp.leavePlanID }, type: "AssignPlanToEmployee" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// Resolve a single employee's plan — useful for HR debugging / "why did this
// person get this plan?" introspection. Read-only.
export const HandleResolveForEmployee = async (req, res) => {
    try {
        const { employeeID } = req.params
        const emp = await Employee.findById(employeeID)
            .populate("designation", "name")
            .populate("jobGrade", "name")
            .populate("department", "name")
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" })
        if (!await isOrgInScope(req, emp.organizationID)) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }
        await fillDeputedHostFields([emp])
        const plan = await resolveLeavePlanForEmployee(emp, emp.organizationID)
        return res.status(200).json({ success: true, data: { resolvedPlan: plan, currentlyAssigned: emp.leavePlanID }, type: "ResolveForEmployee" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}
