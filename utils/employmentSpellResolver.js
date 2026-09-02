// Shared "effective tenure" resolver for the rejoin lifecycle. Single choke point every
// tenure/eligibility-sensitive caller should go through instead of reading
// employee.joiningDate raw — keeps the "was this employee's prior service restored?"
// decision in exactly one place.
import { EmploymentSpell } from "../models/EmploymentSpell.model.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// One lookup, read-only. Returns null when this employee was never a rejoin (the common case).
export const getEmploymentSpell = async (employeeId) => {
    if (!employeeId) return null;
    return EmploymentSpell.findOne({ employeeID: employeeId }).lean();
};

// Shifts joiningDate BACK by the frozen priorTenureDays when the employee's rejoin was
// recorded with rejoinPolicy.restoreTenure = true. Returns the raw joiningDate unchanged for
// every other employee (never rejoined, or rejoined without restoring tenure) — zero
// behavior change for the overwhelming common case.
export const getEffectiveJoiningDateForTenure = async (employee) => {
    const joiningDate = employee?.joiningDate ? new Date(employee.joiningDate) : null;
    if (!joiningDate) return joiningDate;

    const spell = await getEmploymentSpell(employee._id);
    if (!spell?.rejoinPolicy?.restoreTenure || !spell.priorTenureDays) return joiningDate;

    return new Date(joiningDate.getTime() - spell.priorTenureDays * DAY_MS);
};

// Same shift, gated on rejoinPolicy.resetEligibility === false instead — the rare
// non-default case where HR explicitly said leave-eligibility waiting periods should NOT
// restart from the rejoin date (resetEligibility:true, the default, needs this function at
// all — a fresh doc's own joiningDate already does the right thing with zero extra code).
export const getEffectiveJoiningDateForEligibility = async (employee) => {
    const joiningDate = employee?.joiningDate ? new Date(employee.joiningDate) : null;
    if (!joiningDate) return joiningDate;

    const spell = await getEmploymentSpell(employee._id);
    if (!spell || spell.rejoinPolicy?.resetEligibility !== false || !spell.priorTenureDays) return joiningDate;

    return new Date(joiningDate.getTime() - spell.priorTenureDays * DAY_MS);
};

// Given an employee object (already fetched by the caller), returns EITHER the same object
// unchanged OR a shallow clone with joiningDate swapped to the effective eligibility date —
// for callers that hand the employee straight into getEffectiveGrant/isEligibleAsOf, which
// read employee.joiningDate directly and have no concept of a rejoin. Only clones when a
// spell with resetEligibility:false actually exists, so this is a no-op for every employee
// who was never rejoined (or rejoined with the default resetEligibility:true).
export const withEffectiveJoiningDateForEligibility = async (employee) => {
    if (!employee?.joiningDate) return employee;
    const effective = await getEffectiveJoiningDateForEligibility(employee);
    if (effective.getTime() === new Date(employee.joiningDate).getTime()) return employee;
    return { ...employee, joiningDate: effective };
};

// priorTenureDays helper — computed once at rejoin time from a snapshot of the OLD spell's
// own start/end dates. Exported so both the rejoin-creation handler and any future caller
// compute it identically.
export const computeTenureDays = (startDate, endDate) => {
    if (!startDate || !endDate) return 0;
    const days = Math.round((new Date(endDate).getTime() - new Date(startDate).getTime()) / DAY_MS);
    return Math.max(0, days);
};
