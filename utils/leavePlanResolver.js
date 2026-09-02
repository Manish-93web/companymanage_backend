import mongoose from "mongoose"
import { LeavePlan } from "../models/LeavePlan.model.js"
import { LeavePlanAssignmentRule } from "../models/LeavePlanAssignmentRule.model.js"
import { fetchAncestorOrganizationIds } from "./hierarchy.js"

// Read a dotted-path value from an object. Used to evaluate rule.field against
// an Employee document — keeps things dynamic so future fields work without code change.
const readPath = (obj, dottedPath) => {
    if (!obj || !dottedPath) return undefined
    return dottedPath.split(".").reduce((acc, key) => (acc == null ? undefined : acc[key]), obj)
}

// Coerce ObjectId-ish values to plain string for comparison.
const stringify = (v) => {
    if (v == null) return v
    if (v instanceof mongoose.Types.ObjectId) return v.toString()
    if (typeof v === "object" && v._id) return v._id.toString()
    return v
}

// Evaluate a single condition. Operators are referenced by code (matches Lookup
// codes in domain "leave.assignment.operator"). Adding a new operator =
// adding a Lookup row + extending this switch.
const evaluateCondition = (employeeValue, operator, ruleValue) => {
    const empVal = stringify(employeeValue)
    const ruleArr = Array.isArray(ruleValue) ? ruleValue.map(stringify) : null

    switch (operator) {
        case "equals":
            return empVal == stringify(ruleValue)
        case "notEquals":
            return empVal != stringify(ruleValue)
        case "in":
            return ruleArr ? ruleArr.includes(empVal) : false
        case "notIn":
            return ruleArr ? !ruleArr.includes(empVal) : true
        case "exists":
            return empVal !== undefined && empVal !== null && empVal !== ""
        case "notExists":
            return empVal === undefined || empVal === null || empVal === ""
        default:
            // Unknown operator — fail closed (don't accidentally assign a plan)
            return false
    }
}

// Evaluate a rule against an employee — ALL conditions must match (AND).
const ruleMatches = (rule, employee) => {
    if (!rule.conditions || rule.conditions.length === 0) return true
    return rule.conditions.every(cond => {
        const empVal = readPath(employee, cond.field)
        return evaluateCondition(empVal, cond.operator, cond.value)
    })
}

// Build the org search order for plan resolution: own org first (most-specific),
// then ancestor orgs (so a parent group can define blanket rules that propagate
// down to all child orgs without each child re-declaring them).
const buildOrgSearchOrder = async (organizationID) => {
    const ancestors = await fetchAncestorOrganizationIds(organizationID)
    return [organizationID.toString(), ...ancestors.map(a => a.toString())]
}

// Resolve the LeavePlan for an employee within a given organization.
//
// Resolution order (most-specific wins):
//   1. Assignment rules (declarative, supports complex multi-condition logic)
//   2. Designation.leavePlanID (admin shortcut on Designation form)
//   3. Department.leavePlanID (admin shortcut on Department form)
//   4. Org default plan (one per org, walks ancestor chain)
//
// Walks own org → ancestor orgs at each step. Returns null if nothing matches.
export const resolveLeavePlanForEmployee = async (employee, organizationID) => {
    if (!employee || !organizationID) return null

    const orgSearchOrder = await buildOrgSearchOrder(organizationID)

    // Pass 1: declarative rules — check each org level, sorted by priority
    for (const orgID of orgSearchOrder) {
        const rules = await LeavePlanAssignmentRule
            .find({ organizationID: orgID, isActive: true })
            .sort({ priority: 1, createdAt: 1 })
            .lean()
        for (const rule of rules) {
            if (ruleMatches(rule, employee)) {
                const plan = await LeavePlan.findById(rule.planID)
                if (plan && plan.isActive) return plan
            }
        }
    }

    // Pass 2: Designation shortcut. Read leavePlanID off the employee's designation.
    // Employee.designation may be an ObjectId or a populated doc — handle both.
    const desigID = employee.designation?._id || employee.designation
    if (desigID) {
        const { Designation } = await import("../models/Designation.model.js")
        const desig = await Designation.findById(desigID).select("leavePlanID").lean()
        if (desig?.leavePlanID) {
            const plan = await LeavePlan.findById(desig.leavePlanID)
            if (plan && plan.isActive) return plan
        }
    }

    // Pass 3: Department shortcut.
    const deptID = employee.department?._id || employee.department
    if (deptID) {
        const { Department } = await import("../models/Department.model.js")
        const dept = await Department.findById(deptID).select("leavePlanID").lean()
        if (dept?.leavePlanID) {
            const plan = await LeavePlan.findById(dept.leavePlanID)
            if (plan && plan.isActive) return plan
        }
    }

    // Pass 4: org default plan — closest ancestor wins
    for (const orgID of orgSearchOrder) {
        const defaultPlan = await LeavePlan.findOne({ organizationID: orgID, isDefault: true, isActive: true })
        if (defaultPlan) return defaultPlan
    }

    return null
}

// Fetches the per-leaveType override map for a single employee in one call.
// Returns: { allowedIDs: Set<string> | null, overrides: Map<string, perPlanEntry> }
//   - allowedIDs === null when employee has no plan (legacy behavior — all leave types apply)
//   - allowedIDs is empty Set when plan has zero leave types (cohort gets no leaves)
// Used by leave handlers that need to honor plan filtering + per-plan maxDaysOverride.
export const getPlanContext = async (employee) => {
    if (!employee?.leavePlanID) return { allowedIDs: null, overrides: new Map() }
    const plan = await LeavePlan.findById(employee.leavePlanID).lean()
    if (!plan || !plan.isActive) return { allowedIDs: null, overrides: new Map() }
    const allowedIDs = new Set()
    const overrides = new Map()
    for (const e of (plan.leaveTypes || [])) {
        if (!e.leaveTypeID) continue
        const id = e.leaveTypeID.toString()
        allowedIDs.add(id)
        overrides.set(id, e)
    }
    return { allowedIDs, overrides, plan }
}

// Apply plan override to a leaveType doc (for getEffectiveGrant). Returns a shallow
// copy with maxDaysOverride applied if present, otherwise the original.
export const applyPlanOverrideToLeaveType = (leaveType, override) => {
    if (!override || override.maxDaysOverride == null) return leaveType
    return { ...leaveType, maxDays: override.maxDaysOverride }
}

// Bulk preview — for Q2 "preview before apply" UX.
// Mirrors `resolveLeavePlanForEmployee` resolution order EXACTLY:
//   rules → designation shortcut → department shortcut → org default
// Pre-fetches all relevant data in a constant number of queries so 1000+ employees stay fast.
//
// Returns: { assignments: [{ employeeID, currentPlanID, proposedPlanID }], unmatchedEmployeeIDs, planCounts }
export const previewPlanAssignments = async (employees, organizationID) => {
    const orgSearchOrder = await buildOrgSearchOrder(organizationID)

    // Pre-fetch rules for every org level once
    const rulesByOrg = {}
    for (const orgID of orgSearchOrder) {
        rulesByOrg[orgID] = await LeavePlanAssignmentRule
            .find({ organizationID: orgID, isActive: true })
            .sort({ priority: 1, createdAt: 1 })
            .lean()
    }

    // Pre-fetch all designations + departments referenced by these employees,
    // grab their leavePlanID shortcuts in one go each.
    const desigIDs = [...new Set(employees.map(e => (e.designation?._id || e.designation)?.toString()).filter(Boolean))]
    const deptIDs = [...new Set(employees.map(e => (e.department?._id || e.department)?.toString()).filter(Boolean))]
    const desigPlanMap = new Map()
    const deptPlanMap = new Map()
    if (desigIDs.length > 0) {
        const { Designation } = await import("../models/Designation.model.js")
        const desigs = await Designation.find({ _id: { $in: desigIDs }, leavePlanID: { $ne: null } }).select("leavePlanID").lean()
        for (const d of desigs) desigPlanMap.set(d._id.toString(), d.leavePlanID)
    }
    if (deptIDs.length > 0) {
        const { Department } = await import("../models/Department.model.js")
        const depts = await Department.find({ _id: { $in: deptIDs }, leavePlanID: { $ne: null } }).select("leavePlanID").lean()
        for (const d of depts) deptPlanMap.set(d._id.toString(), d.leavePlanID)
    }

    // Pre-fetch all candidate plan IDs once and validate isActive in a single query
    const candidatePlanIDs = new Set([
        ...Object.values(rulesByOrg).flat().map(r => r.planID?.toString()),
        ...Array.from(desigPlanMap.values()).map(id => id?.toString()),
        ...Array.from(deptPlanMap.values()).map(id => id?.toString()),
    ].filter(Boolean))
    const activePlanIDs = new Set(
        candidatePlanIDs.size > 0
            ? (await LeavePlan.find({ _id: { $in: [...candidatePlanIDs] }, isActive: true }).select("_id").lean()).map(p => p._id.toString())
            : []
    )

    let defaultPlanID = null
    for (const orgID of orgSearchOrder) {
        const dp = await LeavePlan.findOne({ organizationID: orgID, isDefault: true, isActive: true }).select("_id").lean()
        if (dp) { defaultPlanID = dp._id; break }
    }

    const planCounts = new Map()
    const assignments = []
    const unmatchedEmployeeIDs = []

    const isUsable = (planID) => planID && activePlanIDs.has(planID.toString())

    for (const emp of employees) {
        let resolvedPlanID = null

        // 1. Rules
        outer: for (const orgID of orgSearchOrder) {
            for (const rule of rulesByOrg[orgID]) {
                if (ruleMatches(rule, emp) && isUsable(rule.planID)) {
                    resolvedPlanID = rule.planID
                    break outer
                }
            }
        }

        // 2. Designation shortcut
        if (!resolvedPlanID) {
            const dID = (emp.designation?._id || emp.designation)?.toString()
            const candidate = dID && desigPlanMap.get(dID)
            if (isUsable(candidate)) resolvedPlanID = candidate
        }

        // 3. Department shortcut
        if (!resolvedPlanID) {
            const dID = (emp.department?._id || emp.department)?.toString()
            const candidate = dID && deptPlanMap.get(dID)
            if (isUsable(candidate)) resolvedPlanID = candidate
        }

        // 4. Default plan
        if (!resolvedPlanID && defaultPlanID) resolvedPlanID = defaultPlanID

        if (resolvedPlanID) {
            const key = resolvedPlanID.toString()
            planCounts.set(key, (planCounts.get(key) || 0) + 1)
        } else {
            unmatchedEmployeeIDs.push(emp._id)
        }

        assignments.push({
            employeeID: emp._id,
            currentPlanID: emp.leavePlanID || null,
            proposedPlanID: resolvedPlanID
        })
    }

    return {
        assignments,
        unmatchedEmployeeIDs,
        planCounts: Object.fromEntries(planCounts)
    }
}
