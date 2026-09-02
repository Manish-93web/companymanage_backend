/**
 * gratuityEngine.js
 *
 * Payment of Gratuity Act, 1972 — single source for eligibility + amount math.
 *
 * Previously duplicated in two places that had silently drifted apart:
 *   - controllers/StatutoryReports.controller.js (Gratuity Register report) — correct
 *     4yr+240day nuance and ₹20L cap.
 *   - controllers/FullFinalSettlement.controller.js (actual F&F payout) — flat 5-year
 *     check with NO 240-day nuance and NO cap at all, so a real separation payout could
 *     both disagree with the report AND exceed the statutory exemption limit.
 * Every eligibility-years/cap constant here is also now org-configurable via
 * StatutoryConfig (gratuityEnabled/gratuityEligibilityYears/
 * gratuityEligibilityDaysInFinalYear/gratuityCap) rather than hardcoded, so a change in
 * law (or an org's own scheme) doesn't require a code change.
 */

const YEAR_MS = 365.25 * 24 * 3600 * 1000;

/**
 * Completed years of service + eligibility as of a given date.
 *
 * Per the Act: eligibility is N years (default 5) of continuous service, where the final
 * year counts once (N-1) years + a configurable number of days (default 240; 190 for
 * below-ground mine work) are completed. Separately, for the AMOUNT calculation, a
 * fraction of a year over 6 months rounds UP to a full year — that rounding rule is fixed
 * by the Act itself and not exposed as a config knob.
 *
 * @param {Date|string} joiningDate
 * @param {Date} asOn — date of separation, or FY-end for accrual reporting
 * @param {object} [config] — StatutoryConfig doc (or plain object); Act defaults apply when absent/unset
 * @returns {{ years: number, eligible: boolean } | null} null if joiningDate is missing or asOn precedes it
 */
export function gratuityService(joiningDate, asOn, config = null) {
    if (!joiningDate) return null;
    const frac = (new Date(asOn) - new Date(joiningDate)) / YEAR_MS;
    if (frac < 0) return null;

    const eligibilityYears = config?.gratuityEligibilityYears ?? 5;
    const finalYearDays = config?.gratuityEligibilityDaysInFinalYear ?? 240;

    let years = Math.floor(frac);
    if (frac - years > 0.5) years += 1; // >6 months rounds up (Act)

    const eligible = frac >= (eligibilityYears - 1 + finalYearDays / 365);
    return { years, eligible };
}

/**
 * Gratuity amount: (15/26) × last-drawn wages (Basic+DA) × completed years, capped at the
 * statutory exemption limit. Returns 0 if the org has gratuity disabled, service isn't
 * eligible yet, or joiningDate/asOn are missing/invalid.
 *
 * @param {number} wages — last-drawn Basic+DA (see utils/statutoryEngine.js computeGratuityBase)
 * @param {Date|string} joiningDate
 * @param {Date|string} asOn
 * @param {object} [config] — StatutoryConfig doc; Act defaults apply when absent/unset
 * @returns {number}
 */
export function computeGratuityAmount(wages, joiningDate, asOn, config = null) {
    if (config && config.gratuityEnabled === false) return 0;
    const svc = gratuityService(joiningDate, asOn, config);
    if (!svc || !svc.eligible) return 0;
    const cap = config?.gratuityCap ?? 2000000;
    return Math.min(cap, Math.round((15 / 26) * (Number(wages) || 0) * svc.years));
}
