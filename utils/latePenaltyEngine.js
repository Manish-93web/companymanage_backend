/**
 * latePenaltyEngine.js
 *
 * Legacy "Simple" late-coming penalty (Bands-mode orgs don't use this — their
 * per-day `payPenaltyDays` from resolveBandOutcome() IS already the day count).
 *
 * Rule, entirely config-driven (WorkingHours.latePenaltyType /.lateDaysAllowed /
 * .latePenaltyFrequency / .latePenaltyDeductionDays): once an employee has more
 * late days in the month than `lateDaysAllowed`, every further `latePenaltyFrequency`
 * late days triggers one deduction "set" worth `latePenaltyDeductionDays` (or a
 * flat half/full day, keyed off `latePenaltyType`) days of pay.
 *
 * Extracted verbatim from computeEmployeeSalaryCore §9 so payroll and the
 * monthly attendance report ("Loss of Pay due to late" column) can never diverge.
 */
export const computeLegacyLatePenaltyDays = ({ lateDaysCount, lateDates = [], workingHoursConfig }) => {
    const latePenaltyType = workingHoursConfig?.latePenaltyType || 'None';
    if (latePenaltyType === 'None') return { occurrences: 0, penaltyDays: 0, frac: 0, penaltySets: [] };

    const lateDaysAllowed = workingHoursConfig?.lateDaysAllowed || 0;
    const latePenaltyFreq = workingHoursConfig?.latePenaltyFrequency ?? 3;
    if (lateDaysCount <= lateDaysAllowed) return { occurrences: 0, penaltyDays: 0, frac: 0, penaltySets: [] };

    const occ = Math.floor((lateDaysCount - lateDaysAllowed) / latePenaltyFreq);
    if (occ <= 0) return { occurrences: 0, penaltyDays: 0, frac: 0, penaltySets: [] };

    const frac = workingHoursConfig?.latePenaltyDeductionDays > 0
        ? workingHoursConfig.latePenaltyDeductionDays
        : (latePenaltyType === 'Half-Day' ? 0.5 : 1.0);

    const penDates = lateDates.slice(lateDaysAllowed);
    const penaltySets = [];
    for (let i = 0; i < occ; i++)
        penaltySets.push({ dates: penDates.slice(i * latePenaltyFreq, (i + 1) * latePenaltyFreq) });

    return { occurrences: occ, penaltyDays: occ * frac, frac, penaltySets };
};

export default computeLegacyLatePenaltyDays;
