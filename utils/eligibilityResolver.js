// Central engine for "is this employee eligible for this leave type today?"
// Combines Plan membership (F2) + per-LeaveType eligibility rule (F1).
//
// Both layers are opt-in. If a plan exists, only leave types in the plan apply.
// If a leave type has eligibilityRule.enabled, the employee must have crossed
// the eligibility date computed from the configured anchor field + offset.

import { LeavePlan } from "../models/LeavePlan.model.js"

const readPath = (obj, dottedPath) => {
    if (!obj || !dottedPath) return undefined
    return dottedPath.split(".").reduce((acc, key) => (acc == null ? undefined : acc[key]), obj)
}

// Add an offset to a date in a given unit. Unit is a Lookup code — supported
// codes ship as system seeds: days, weeks, months, years. Future units can be
// added by registering a Lookup row AND a case here.
const addOffset = (date, value, unit) => {
    if (!date) return null
    const d = new Date(date)
    if (isNaN(d.getTime())) return null
    const v = Number(value) || 0
    switch (unit) {
        case "days":   d.setDate(d.getDate() + v); break
        case "weeks":  d.setDate(d.getDate() + v * 7); break
        case "months": d.setMonth(d.getMonth() + v); break
        case "years":  d.setFullYear(d.getFullYear() + v); break
        default:       d.setMonth(d.getMonth() + v); break  // sane fallback
    }
    return d
}

// Compute the earliest date this employee becomes eligible to accrue this
// leave type. Returns null if no eligibility rule is set (always eligible).
export const getEligibilityDate = (leaveType, employee, planOverride = null) => {
    const rule = (planOverride && planOverride.eligibilityRuleOverride) || leaveType?.eligibilityRule
    if (!rule || !rule.enabled) return null

    const anchorVal = readPath(employee, rule.anchorField)
    if (!anchorVal) return null  // anchor field empty → can't gate, treat as eligible

    return addOffset(anchorVal, rule.offsetValue, rule.offsetUnit)
}

// Boolean check: is the employee eligible for this leave type as of `asOfDate`?
export const isEligibleAsOf = (leaveType, employee, asOfDate = new Date(), planOverride = null) => {
    const eligDate = getEligibilityDate(leaveType, employee, planOverride)
    if (!eligDate) return true
    return new Date(asOfDate) >= eligDate
}

// Plan membership check. Returns:
//   { allowed: true,  override: <perPlanOverride|null> } if plan permits this leave type
//   { allowed: false, reason: "not in plan" }            if plan exists but doesn't include it
// If employee has no plan (legacy), returns { allowed: true, override: null }.
export const checkPlanMembership = async (employee, leaveTypeID) => {
    if (!employee?.leavePlanID) return { allowed: true, override: null }
    const plan = await LeavePlan.findById(employee.leavePlanID).lean()
    if (!plan || !plan.isActive) return { allowed: true, override: null }

    const ltID = leaveTypeID?.toString?.() || String(leaveTypeID)
    const entry = (plan.leaveTypes || []).find(e => e.leaveTypeID?.toString() === ltID)
    if (!entry) return { allowed: false, reason: `Leave type not included in assigned plan "${plan.name}"` }
    return { allowed: true, override: entry, plan }
}

// Combined gate — both plan + eligibility rule must pass.
export const isEmployeeEligibleForLeaveType = async (employee, leaveType, asOfDate = new Date()) => {
    if (!employee || !leaveType) return { allowed: false, reason: "missing employee or leave type" }

    const planCheck = await checkPlanMembership(employee, leaveType._id)
    if (!planCheck.allowed) return planCheck

    if (!isEligibleAsOf(leaveType, employee, asOfDate, planCheck.override)) {
        const eligDate = getEligibilityDate(leaveType, employee, planCheck.override)
        return {
            allowed: false,
            reason: `Not yet eligible — accrual starts on ${eligDate?.toISOString?.().split("T")[0] || "(unknown date)"}`,
            eligibilityDate: eligDate
        }
    }

    return { allowed: true, override: planCheck.override || null }
}
