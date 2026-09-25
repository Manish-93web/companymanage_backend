/**
 * CtcBreakup.service.js — turn an annual CTC into a real compensation annexure.
 *
 * WHY THIS EXISTS
 * ---------------
 * An offer or appointment letter's annexure is a legal statement of what someone will be
 * paid. Printing a single "Annual CTC ₹9,00,000" row is not an annexure — every Indian
 * appointment letter carries the component break-up (Basic, HRA, allowances, employer
 * contributions, gross, deductions).
 *
 * The employee's own `Salary` master already gives that break-up — but ONLY once payroll
 * has been set up for them. A new joiner and a candidate have no salary master at all, and
 * they are exactly the people who receive offer and appointment letters. So the break-up
 * has to be DERIVED from the CTC.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE HARD RULE: NEVER INVENT A PERCENTAGE.
 *
 * It is trivial to write `basic = ctc * 0.40` and produce a beautiful annexure. It would
 * also be a fabricated number on a legal document, and different from what the company
 * actually pays. Every component and every percentage here comes from the org's OWN
 * `SalarySet` records. If the org has not configured a derivable structure, this returns
 * `{ ok: false, reason }` and the caller must say so — it must never fall back to a
 * plausible-looking guess.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * HOW THE SOLVE WORKS
 * -------------------
 * Forward evaluation (components -> total) is what `utils/salaryEngine.js` does. Here the
 * problem is the inverse: given a target CTC, find the anchor (usually Basic) that makes
 * everything sum to it.
 *
 * That is solved NUMERICALLY (bisection), not algebraically, and deliberately so: an org's
 * components can carry maxLimit, minLimit, roundUp and gross-based conditions, which make
 * the closed-form algebra wrong precisely at the boundaries (the PF ceiling, for instance).
 * Bisection treats the org's own formula evaluation as a black box, so it stays correct for
 * any structure the org configures — including ones added after this file was written.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CTC IS NOT GROSS.
 *
 * CTC = gross earnings + what the EMPLOYER pays on top (PF employer share, EDLI, admin
 * charges, ESI employer, LWF employer). Solving the anchor so that GROSS equals the target
 * would overstate take-home and understate nothing — the printed annexure would simply not
 * be the CTC that was offered. The solve therefore targets gross + employer statutory.
 *
 * And that statutory layer is NOT re-implemented here. `utils/statutoryEngine.js`
 * (`computeStatutory`) owns PF/ESI/PT/LWF/TDS, driven by the org's own `StatutoryConfig` —
 * see the ANTI-DUPLICATION REGISTER in Docs/STATUTORY_COMPLIANCE_PLAN.md §0, which names it
 * as the file to extend and never to copy. Whether a component appears at all is the org's
 * config talking: an org with PF disabled gets no PF rows, and an org with TDS enabled gets
 * a TDS line computed from the same code payroll will use.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * See Docs/LETTER_TEMPLATE_ENGINE_PLAN.md and Docs/STATUTORY_COMPLIANCE_PLAN.md.
 */

import { resolveUsableSalarySets } from '../utils/salarySetScope.js';
import { resolveStatutoryConfigForOrg } from '../utils/statutoryConfigScope.js';
import { computeStatutory, computePFBase } from '../utils/statutoryEngine.js';
import { getTaxConfig } from '../utils/taxConfigCache.js';

/** Components whose amount is an independent per-employee figure, not a derived one. */
const isAnchorCandidate = (s) => (s.type === 'Earning' && (s.calcType === 'Flat' || !s.calcType));

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * Evaluate the org's structure for a given anchor value.
 *
 * Mirrors `utils/salaryEngine.js`'s three-pass order (flat -> percentage/formula earnings
 * -> deductions) because a component's base is the amounts already evaluated before it;
 * evaluating in a different order silently changes every derived figure.
 */
const evaluateStructure = (sets, anchorId, anchorMonthly, totalSalaryBase = 0, employerStatutory = null) => {
    const amounts = new Map();
    const rows = [];
    let gross = 0;

    const baseValueOf = (cfg) => {
        // '% of Total Salary' short-circuits the component walk entirely, exactly as
        // salaryEngine.js's `getBaseValue` does: the base is the contracted total, never
        // anything derived from the other components (and `baseComponents` is deliberately
        // ignored — a component cannot be a percentage of the total AND of a component list).
        // `totalSalaryBase` is the GROSS the caller is converging on, because that is what
        // `Salary.totalSalary` holds and therefore what payroll will price these against.
        if (cfg.baseType === 'TotalSalary') return totalSalaryBase;
        const bases = cfg.baseComponents || [];
        if (!bases.length) return gross;                    // no explicit base => on gross so far
        return bases.reduce((sum, b) => sum + (amounts.get(String(b)) || 0), 0);
    };

    const conditionHolds = (cfg, currentGross) => {
        const c = cfg.formulaConfig?.condition;
        if (!c || c.field !== 'GrossSalary') return true;
        const t = num(c.value);
        switch (c.operator) {
            case '<': return currentGross < t;
            case '<=': return currentGross <= t;
            case '>': return currentGross > t;
            case '>=': return currentGross >= t;
            case '==': return currentGross === t;
            case '!=': return currentGross !== t;
            default: return true;
        }
    };

    const applyLimits = (cfg, amount) => {
        const f = cfg.formulaConfig || {};
        let a = amount;
        if (Number.isFinite(f.maxLimit) && f.maxLimit !== null) a = Math.min(a, f.maxLimit);
        if (Number.isFinite(f.minLimit) && f.minLimit !== null) a = Math.max(a, f.minLimit);
        if (f.roundUp) a = Math.ceil(a);
        return a;
    };

    /**
     * Price one derived (non-Flat) component — the Percentage and Formula branches kept
     * distinct exactly as salaryEngine.js Passes 2 and 3 keep them:
     *
     *   Percentage → rate lives in `defaultValue`; NO limits, condition or subtractions.
     *   Formula    → rate lives in `formulaConfig.percentage`; limits/condition/subtractions
     *                all apply.
     *
     * Reading `formulaConfig.percentage` for BOTH — which this did before — priced every
     * Percentage component at ₹0, because a Percentage component never populates that field.
     * Any org that builds its structure out of Percentage components (Basic = % of Total,
     * HRA = % of Basic) therefore derived an all-zero break-up and was then refused outright
     * by the `derivable` guard in deriveCtcBreakup, while its MONTHLY PAYROLL was correct.
     */
    const priceDerived = (cfg) => {
        if (cfg.calcType === 'Percentage') {
            return (baseValueOf(cfg) * num(cfg.defaultValue)) / 100;
        }
        const f = cfg.formulaConfig || {};
        let base = baseValueOf(cfg);
        for (const sub of (f.subtractComponents || [])) base -= (amounts.get(String(sub)) || 0);
        // Employer-side statutory the component is configured to absorb. The amounts arrive
        // already computed by statutoryEngine (never derived here — see the ANTI-DUPLICATION
        // REGISTER in Docs/STATUTORY_COMPLIANCE_PLAN.md §0), and are 0 on the first pass of the
        // fixed point in evaluateConverged because ESI cannot be known until gross is.
        if (cfg.subtractStatutory?.employerPF) base -= num(employerStatutory?.pf);
        if (cfg.subtractStatutory?.employerESI) base -= num(employerStatutory?.esi);
        return conditionHolds(cfg, gross) ? applyLimits(cfg, (base * num(f.percentage)) / 100) : 0;
    };

    // PASS 1 — flat earnings. The anchor takes the trial value; other flats use their
    // configured defaultValue (a fixed allowance such as Conveyance).
    for (const s of sets) {
        if (!isAnchorCandidate(s)) continue;
        const amount = String(s._id) === String(anchorId) ? anchorMonthly : num(s.defaultValue);
        amounts.set(String(s._id), amount);
        gross += amount;
        rows.push({ id: String(s._id), label: s.name, type: 'Earning', amount });
    }

    // PASS 2 — derived earnings.
    //
    // Total-based components are priced FIRST, then everything that might reference them —
    // the same split salaryEngine.js Pass 2 enforces via `isTotalBasedEarning`. Without it
    // "HRA = 50% of Basic" can be reached before Basic is priced, read it as 0, and settle
    // at ₹0 silently, on a structure that looks completely ordinary.
    const derivedEarnings = sets.filter(s => s.type === 'Earning' && !isAnchorCandidate(s));
    const pass2Order = [
        ...derivedEarnings.filter(s => s.baseType === 'TotalSalary'),
        ...derivedEarnings.filter(s => s.baseType !== 'TotalSalary'),
    ];
    for (const s of pass2Order) {
        const amount = priceDerived(s);
        amounts.set(String(s._id), amount);
        gross += amount;
        rows.push({ id: String(s._id), label: s.name, type: 'Earning', amount });
    }

    // PASS 3 — NON-STATUTORY deductions only (a company component such as a loan or a
    // canteen recovery). PF/ESI/PT/LWF/TDS are NOT computed here: they come from
    // `statutoryEngine.computeStatutory`, driven by the org's StatutoryConfig, so this
    // annexure and the payslip cannot disagree about them.
    const deductions = [];
    let totalDeductions = 0;
    for (const s of sets) {
        if (s.type !== 'Deduction') continue;
        let amount;
        if (s.calcType === 'Flat' || !s.calcType) {
            amount = num(s.defaultValue);
        } else {
            // Same Percentage-vs-Formula split as Pass 2 — a Percentage deduction (an org's
            // own 0.75%-of-gross line, say) priced at ₹0 here for the same reason.
            amount = priceDerived(s);
        }
        amounts.set(String(s._id), amount);
        totalDeductions += amount;
        deductions.push({ id: String(s._id), label: s.name, type: 'Deduction', amount });
    }

    // Shaped for computePFBase, which decides PF applicability per component via
    // `includeInPFBase` with a keyword fallback — the org's rule, not a guess here.
    const breakdown = rows.map(r => {
        const cfg = sets.find(s => String(s._id) === r.id);
        return { name: r.label, amount: r.amount, type: 'Earning', includeInPFBase: cfg?.includeInPFBase };
    });

    return { rows, deductions, gross, totalDeductions, breakdown };
};

/**
 * `evaluateStructure`, with '% of Total Salary' components resolved against the gross the
 * structure itself produces.
 *
 * WHY A FIXED POINT. `Salary.totalSalary` holds the GROSS (`ctcMonthly` is derived on top of
 * it — see models/Salary.model.js), so at payroll time salaryEngine prices a TotalSalary
 * component against the gross. A CTC solve does not know that gross up front: it is the very
 * thing the anchor is being solved for. So iterate — price the structure, feed the resulting
 * gross back in as the total, repeat until it stops moving.
 *
 * This converges whenever the TotalSalary percentages sum to under 100% (the iteration is a
 * contraction with exactly that factor: at 75% allocated, the error falls 4x per pass). A
 * structure allocating 100% or more of its own total has no finite solution, and is reported
 * as `unconverged` so the caller can refuse rather than print a fabricated figure.
 *
 * Structures with no TotalSalary component are unaffected — they evaluate exactly once, as
 * they always did.
 */
const evaluateConverged = (sets, anchorId, anchorMonthly, statutoryFor = null) => {
    const usesTotal = sets.some(s => s.baseType === 'TotalSalary');
    // A component that absorbs employer PF/ESI is the second reason to iterate, and a harder
    // one: employer ESI is a percentage OF GROSS, and gross includes this very component. So
    // the amount to subtract cannot be known before the component is priced. Seeded at 0 and
    // converged alongside the total.
    const usesStat = sets.some(s => s.subtractStatutory?.employerPF || s.subtractStatutory?.employerESI);
    if (!usesTotal && !usesStat) return evaluateStructure(sets, anchorId, anchorMonthly);

    let totalBase = anchorMonthly;
    let stat = { pf: 0, esi: 0 };
    let out = evaluateStructure(sets, anchorId, anchorMonthly, totalBase, stat);
    for (let i = 0; i < 100; i++) {
        const nextTotal = usesTotal ? out.gross : totalBase;
        let nextStat = stat;
        if (usesStat && statutoryFor) {
            const s = statutoryFor(out) || {};
            nextStat = { pf: num(s.pfEmployer), esi: num(s.esiEmployer) };
        }
        const settled = Math.abs(nextTotal - totalBase) < 0.005
            && Math.abs(nextStat.pf - stat.pf) < 0.005
            && Math.abs(nextStat.esi - stat.esi) < 0.005;
        if (settled) return out;
        totalBase = nextTotal;
        stat = nextStat;
        out = evaluateStructure(sets, anchorId, anchorMonthly, totalBase, stat);
    }
    return { ...out, unconverged: true };
};

/**
 * Apply the statutory layer and totalise. Shared by BOTH the entered-amounts path and the
 * derived path so the two can never disagree about what CTC means or which deductions
 * apply — the difference between them is only where the gross components came from.
 */
// FY runs April–March. Extracted so a caller pricing the SAME org many times in one
// request (the hike bisection below) can resolve this once instead of on every call.
const currentFyLabel = () => {
    const now = new Date();
    const fyStart = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    return `${fyStart}-${String((fyStart + 1) % 100).padStart(2, '0')}`;
};

const finaliseBreakup = async ({ organizationID, rows, deductions, gross, totalDeductions, breakdown, employeeFlags = null, precomputed = null }) => {
    // Inherits from the parent when this company has no row of its own — the same
    // resolution payroll uses. See utils/statutoryConfigScope.js for what reading only the
    // exact org silently produced here.
    //
    // `precomputed` lets a caller that prices the SAME org repeatedly in one request (the
    // hike bisection in `applyHikeToComponents`) resolve these two once instead of on
    // every iteration — both are DB reads, and a 25-iteration search would otherwise be
    // 25 ancestor walks for a config that cannot have changed mid-request.
    const statConfig = precomputed ? precomputed.statConfig : await resolveStatutoryConfigForOrg(organizationID);
    // The FY is passed EXPLICITLY: `getTaxConfig()` with no argument silently returns the
    // hardcoded fallback constants rather than the Admin-editable per-FY rates, so a TDS
    // figure on the annexure could differ from the one payroll deducts, with nothing to
    // show why.
    const taxCfg = precomputed ? precomputed.taxCfg : await getTaxConfig(currentFyLabel()).catch(() => null);

    // `month` is deliberately NOT passed: PT and LWF are month-dependent (the Maharashtra
    // February ₹300, the half-yearly LWF cycle), and an annexure states the ordinary month,
    // not whichever month the letter happens to be issued in.
    // Employee-level statutory flags, when the caller has an employee in hand (the Salaries
    // page prices a real person). Without them a PF opt-out employee still showed an ₹1,800
    // PF line on their salary record, because this layer only knew the org. A letter
    // annexure has no employee and passes nothing, keeping the org-default pricing.
    const stat = computeStatutory({
        grossSalary: gross,
        pfBase: computePFBase(breakdown, statConfig?.pfApplyOnComponents),
        config: statConfig,
        pfOptOut: employeeFlags?.pfOptOut || false,
        pfRestrictToCeiling: employeeFlags?.pfContributionBasis === 'Actual' ? false
            : (employeeFlags?.pfContributionBasis === 'Ceiling' || employeeFlags?.pfContributionBasis === 'Flat') ? true : null,
        pfFlatAtCeiling: employeeFlags?.pfContributionBasis === 'Flat' ? true
            : (employeeFlags?.pfContributionBasis === 'Ceiling' || employeeFlags?.pfContributionBasis === 'Actual') ? false : null,
        pfEmployerRestrictToCeiling: employeeFlags?.pfEmployerContributionBasis === 'Actual' ? false
            : (employeeFlags?.pfEmployerContributionBasis === 'Ceiling' || employeeFlags?.pfEmployerContributionBasis === 'Flat') ? true : null,
        pfEmployerFlatAtCeiling: employeeFlags?.pfEmployerContributionBasis === 'Flat' ? true
            : (employeeFlags?.pfEmployerContributionBasis === 'Ceiling' || employeeFlags?.pfEmployerContributionBasis === 'Actual') ? false : null,
        esiManualExempt: employeeFlags?.esiManualExempt || false,
        tdsManualExempt: employeeFlags?.tdsManualExempt || false,
        taxRegimeOverride: employeeFlags?.taxRegimePreference || null,
        // `gross` here IS the contracted full-month gross, so it doubles as the ESI
        // coverage wage rate — same rule payroll applies.
        esiWageRate: gross,
        taxCfg,
    });

    const ctcMonthly = gross + stat.totalEmployerStatutory;
    const per = (monthly) => ({ monthly, annual: monthly * 12 });
    // Only what the org actually has switched ON appears. An org with PF disabled gets no
    // PF row rather than a zero row, because a zero row on an annexure reads as a benefit
    // that exists and happens to be nil.
    // `kind` is a STABLE identifier for a statutory line, so a caller that wants to omit
    // one (a letter that must not state a TDS projection) can select it structurally
    // instead of pattern-matching the printed label.
    const nonZero = (label, monthly, kind = '') => (monthly > 0 ? [{ label, kind, ...per(monthly) }] : []);

    return {
        ok: true,
        grossMonthly: gross,
        grossAnnual: gross * 12,
        ctcMonthly,
        ctcAnnual: ctcMonthly * 12,
        rows: rows.map(r => ({ label: r.label, ...per(r.amount) })),
        employerContributions: [
            ...nonZero('Employer PF', stat.pfEmployer, 'pfEmployer'),
            ...nonZero('PF Admin Charges', stat.pfAdminCharges, 'pfAdmin'),
            ...nonZero('EDLI', stat.pfEDLI, 'edli'),
            ...nonZero('Employer ESI', stat.esiEmployer, 'esiEmployer'),
            ...nonZero('Employer LWF', stat.lwfEmployer, 'lwfEmployer'),
        ],
        deductions: [
            ...deductions.map(r => ({ label: r.label, ...per(r.amount) })),
            ...nonZero('Provident Fund', stat.pfEmployee, 'pf'),
            ...nonZero('ESI', stat.esiEmployee, 'esi'),
            ...nonZero('Professional Tax', stat.pt, 'pt'),
            ...nonZero('Labour Welfare Fund', stat.lwfEmployee, 'lwf'),
            ...nonZero('TDS', stat.tds, 'tds'),
        ],
        netMonthly: gross - totalDeductions - stat.totalEmployeeStatutory,
        taxRegime: stat.effectiveTaxRegime,
        statutoryConfigured: !!statConfig,
    };
};

/**
 * Build the annexure from amounts HR TYPED per component.
 *
 * This is the primary path, and deliberately so. Deriving a split from a CTC needs the org
 * to have declared percentages on its components; most orgs (this one included) carry flat
 * per-employee amounts instead, exactly as their `Salary` masters do. Asking for the
 * amounts is honest, takes one screen, and produces the number the company actually pays.
 *
 * The VALUE ADD is everything around those amounts: PF/ESI/PT/LWF/TDS still come from
 * `statutoryEngine` + the org's `StatutoryConfig`, so the employer cost and the deductions
 * are computed by the same code payroll will use — HR types gross components, not statutory.
 *
 * @param {Array} components — [{ salarySetId, monthly }]
 * @returns the same shape as `deriveCtcBreakup`, so one annexure renderer serves both.
 */
export const breakupFromComponents = async ({ organizationID, components = [], employeeFlags = null, precomputed = null }) => {
    const supplied = (Array.isArray(components) ? components : [])
        .filter(c => c && c.salarySetId && num(c.monthly) > 0);
    if (!supplied.length) {
        return { ok: false, reason: 'No salary component amounts were entered.' };
    }

    const ids = supplied.map(c => String(c.salarySetId));
    // Scoped to what this org may USE — own org, ANY ANCESTOR (components are very often
    // defined once at the group level), and system defaults. Same resolver the picker list
    // uses, so a component the user can see is always one they can price; a component from
    // an unrelated tenant still cannot reach this company's letter.
    const usable = await resolveUsableSalarySets(organizationID);
    const byId = new Map(usable.filter(s => ids.includes(String(s._id))).map(s => [String(s._id), s]));

    const unknown = ids.filter(id => !byId.has(id));
    if (unknown.length) {
        return { ok: false, reason: 'One or more salary components are not available to this organisation.' };
    }

    const rows = [];
    const deductions = [];
    let gross = 0;
    let totalDeductions = 0;
    const breakdown = [];

    for (const c of supplied) {
        const s = byId.get(String(c.salarySetId));
        const amount = num(c.monthly);
        if (s.type === 'Deduction') {
            totalDeductions += amount;
            deductions.push({ label: s.name, amount });
        } else {
            gross += amount;
            rows.push({ label: s.name, amount });
            breakdown.push({ name: s.name, amount, type: 'Earning', includeInPFBase: s.includeInPFBase });
        }
    }

    return finaliseBreakup({ organizationID, rows, deductions, gross, totalDeductions, breakdown, employeeFlags, precomputed });
};

/**
 * APPLY A HIKE to an employee's current component list — the input method behind the
 * increment letter's "revised structure" field (Docs/LETTERS_HOW_IT_WORKS.md §3c).
 *
 * A bare percentage is not a safe primitive: gross and CTC diverge the moment PF hits its
 * wage ceiling (a ₹40,000-gross employee's employer PF is capped at ₹1,800, so +10% on
 * gross prices to LESS than +10% on CTC). `base` says which one the typed value means —
 * the CALLER is responsible for printing which one was used; see the doc's wording note.
 *
 * `base: 'ctc'` cannot move gross directly, so the equivalent gross is located by
 * bisecting a single proportional scale of the CURRENT components — CTC is monotonic
 * non-decreasing in gross (employer PF/ESI/LWF never fall as gross rises), the same
 * assumption `deriveCtcBreakup`'s anchor search above already relies on. That scale finds
 * only the TOTAL; the shape actually written back is whatever `distribution` says
 * (`single` can leave every existing component untouched), and the returned numbers are
 * re-priced for real afterwards rather than assumed from the search.
 *
 * `distribution: 'proportional'` scales every Earning component by the same factor and
 * rounds each to the nearest rupee; the rupee remainder rounding leaves behind is pushed
 * onto `balancingComponentId` (or, if none was named, the current largest Earning
 * component) so the printed rows always sum to the printed total.
 * `distribution: 'single'` leaves every existing Earning component exactly as it was and
 * adds the WHOLE increase to `balancingComponentId` alone — required in this mode, since
 * there is no sensible default for "which single component absorbs an entire raise".
 *
 * Deduction-type rows in `currentComponents` pass through unchanged either way: a hike
 * raises what the company pays, not what is recovered from the employee.
 *
 * @returns {Promise<{ok:true, components, targetMonthlyBase, balancingComponentId, breakup}
 *                  | {ok:false, reason}>}
 */
export const applyHikeToComponents = async ({
    organizationID,
    currentComponents = [],
    value,
    unit = '%',
    base = 'gross',
    distribution = 'proportional',
    balancingComponentId = null,
    // Earnings held FIXED — a company-wide hike very often must skip statutory-capped
    // allowances (Children Education/Hostel Allowance and similar), which are benefit
    // ceilings, not merit pay, and must never move just because everything else did.
    // The hike TARGET is still computed against the WHOLE package (excluded amounts
    // count toward "current" and "target" the same as any other earning) — only the
    // SHAPE of how the raise lands skips them.
    excludeComponentIds = [],
}) => {
    const hikeValue = Number(value);
    if (!Number.isFinite(hikeValue)) return { ok: false, reason: 'A numeric hike value is required.' };
    if (!['%', '₹'].includes(unit)) return { ok: false, reason: 'unit must be "%" or "₹".' };
    if (!['gross', 'ctc'].includes(base)) return { ok: false, reason: 'base must be "gross" or "ctc".' };
    if (!['proportional', 'single'].includes(distribution)) return { ok: false, reason: 'distribution must be "proportional" or "single".' };
    if (distribution === 'single' && !balancingComponentId) {
        return { ok: false, reason: 'Choose a component to carry the hike.' };
    }
    const excludeSet = new Set((Array.isArray(excludeComponentIds) ? excludeComponentIds : []).map(String));
    if (balancingComponentId && excludeSet.has(String(balancingComponentId))) {
        return { ok: false, reason: 'The balancing component cannot also be excluded from the hike.' };
    }

    const supplied = (Array.isArray(currentComponents) ? currentComponents : []).filter(c => c && c.salarySetId);
    const ids = [...new Set(supplied.map(c => String(c.salarySetId)))];
    if (balancingComponentId) ids.push(String(balancingComponentId));

    // Same scope rule as breakupFromComponents — own org, any ancestor, or system default.
    const usable = await resolveUsableSalarySets(organizationID);
    const byId = new Map(usable.filter(s => ids.includes(String(s._id))).map(s => [String(s._id), s]));

    const unknown = ids.filter(id => !byId.has(id));
    if (unknown.length) {
        return { ok: false, reason: 'One or more salary components are not available to this organisation.' };
    }
    // A balancing component must be an EARNING. Folding it into a Deduction-type row would
    // double-count that salarySetId: it would carry the hike here AND still appear at its
    // original amount in `deductions` below, and `breakupFromComponents` prices BOTH
    // occurrences (it does not dedupe by id) — a silently wrong, inflated deduction on a
    // legal document. Unreachable via the built UI (the picker only lists Earnings) but
    // this is a directly callable API, so the boundary is validated here too.
    if (balancingComponentId && byId.get(String(balancingComponentId))?.type === 'Deduction') {
        return { ok: false, reason: 'The balancing component must be an earning, not a deduction.' };
    }

    const allEarnings = supplied
        .filter(c => byId.get(String(c.salarySetId))?.type !== 'Deduction')
        .map(c => ({ salarySetId: String(c.salarySetId), monthly: num(c.monthly) }));
    const deductions = supplied
        .filter(c => byId.get(String(c.salarySetId))?.type === 'Deduction')
        .map(c => ({ salarySetId: String(c.salarySetId), monthly: num(c.monthly) }));

    // PARTICIPATING vs FIXED. Everything below that computes a shape (`distributeTo`,
    // the default balancing component) operates on `earnings` (participating) only;
    // `fixedEarnings` is carried through unchanged, exactly like `deductions` already is —
    // but it still counts toward gross/PF-base/CTC, which `deductions` never did, so it
    // cannot simply be folded into that array.
    const earnings = allEarnings.filter(c => !excludeSet.has(c.salarySetId));
    const fixedEarnings = allEarnings.filter(c => excludeSet.has(c.salarySetId));
    const fixedGrossMonthly = fixedEarnings.reduce((s, c) => s + c.monthly, 0);

    const currentGrossMonthly = earnings.reduce((s, c) => s + c.monthly, 0);
    if (currentGrossMonthly <= 0) {
        return {
            ok: false,
            reason: excludeSet.size
                ? 'No non-excluded earning amounts to revise — exclude fewer components, or type/load a structure first.'
                : 'This employee has no current earning amounts to revise — type or load a structure first.',
        };
    }

    // No component named: default to whichever PARTICIPATING component is currently
    // largest, so an unnamed rounding remainder (or, in 'single' mode, the whole hike)
    // lands somewhere visible rather than on an arbitrary — or excluded — row. Scaling by
    // a positive factor preserves ordering, so "largest before" and "largest after" are
    // the same component — safe to resolve once.
    // Precedence: what the caller named → the org's CONFIGURED balancing component → the
    // largest earning.
    //
    // The middle step matters more than it looks. Falling straight through to "largest" put
    // the rounding remainder on Basic Pay in the ordinary Indian structure, because Basic IS
    // the largest earning — so a structure whose whole point is "Basic is exactly 50% of CTC"
    // drifted off that rule every time somebody was given a raise (50.2% after one 10% hike,
    // 50.3% after 20%, compounding across revisions). The remainder belongs on the component
    // the org nominated to absorb remainders, which is what SalarySet.isBalancingComponent
    // says. Excluded components are skipped: absorbing a remainder would move a row the
    // caller explicitly asked to hold still.
    const configuredBalancer = earnings.find(c => byId.get(String(c.salarySetId))?.isBalancingComponent);
    const usedBalancingComponentId = balancingComponentId
        ? String(balancingComponentId)
        : configuredBalancer
            ? String(configuredBalancer.salarySetId)
            : String(earnings.reduce((max, c) => (c.monthly > max.monthly ? c : max), earnings[0]).salarySetId);

    /**
     * Reach a TOTAL earnings gross of `targetGross` using the caller's chosen shape. THE
     * SAME FUNCTION drives both the CTC-base bisection trials below and the final applied
     * result — using a different (e.g. always-proportional) shape to LOCATE the target and
     * then applying a DIFFERENT one (e.g. 'single') would search for a total that shape
     * never actually produces: 'single' piles the whole delta onto one component, which
     * moves the PF base by a different amount than scaling everything proportionally would,
     * so the two shapes do not converge to the same CTC for the same gross target.
     */
    const distributeTo = (targetGross) => {
        if (distribution === 'single') {
            const delta = Math.round(targetGross - currentGrossMonthly);
            const already = earnings.some(c => c.salarySetId === usedBalancingComponentId);
            return already
                ? earnings.map(c => (c.salarySetId === usedBalancingComponentId ? { ...c, monthly: c.monthly + delta } : c))
                : [...earnings, { salarySetId: usedBalancingComponentId, monthly: delta }];
        }
        const factor = targetGross / currentGrossMonthly;
        const rounded = earnings.map(c => ({ ...c, monthly: Math.round(c.monthly * factor) }));
        const remainder = Math.round(targetGross) - rounded.reduce((s, c) => s + c.monthly, 0);
        return remainder === 0
            ? rounded
            : rounded.some(c => c.salarySetId === usedBalancingComponentId)
                ? rounded.map(c => (c.salarySetId === usedBalancingComponentId ? { ...c, monthly: c.monthly + remainder } : c))
                : [...rounded, { salarySetId: usedBalancingComponentId, monthly: remainder }];
    };

    const applyValue = (currentBase) => (unit === '%' ? currentBase * (1 + hikeValue / 100) : currentBase + hikeValue);

    // Resolved ONCE regardless of `base` and reused for every bisection trial AND the
    // final pricing call below (`precomputed` param on `breakupFromComponents`) — without
    // this a 40-iteration bisection would re-walk the org's statutory-config ancestry 40
    // times, and the final call would walk it a 41st time, for a value that cannot change
    // mid-call.
    const statConfig = await resolveStatutoryConfigForOrg(organizationID);
    const taxCfg = await getTaxConfig(currentFyLabel()).catch(() => null);
    const precomputed = { statConfig, taxCfg };

    const ctcForGrossTarget = (targetGross) => {
        // `fixedEarnings` MUST be in this trial — they still count toward gross and the PF
        // base, they simply never move. Omitting them here would price a smaller package
        // than actually exists, understating both gross and employer PF.
        const trial = [...distributeTo(targetGross), ...fixedEarnings].map((c) => {
            const s = byId.get(c.salarySetId);
            return { name: s.name, amount: c.monthly, type: 'Earning', includeInPFBase: s.includeInPFBase };
        });
        const gross = trial.reduce((sum, r) => sum + r.amount, 0);
        const stat = computeStatutory({
            grossSalary: gross,
            pfBase: computePFBase(trial, statConfig?.pfApplyOnComponents),
            config: statConfig,
            taxCfg,
        });
        return gross + stat.totalEmployerStatutory;
    };

    // Both bases apply the hike % to the WHOLE current package (participating + fixed) —
    // "20% company-wide" means 20% of everyone's actual pay, not just the part that is
    // allowed to move.
    let targetGrossMonthly;
    if (base === 'gross') {
        targetGrossMonthly = applyValue(currentGrossMonthly + fixedGrossMonthly);
    } else {
        const currentCtcMonthly = ctcForGrossTarget(currentGrossMonthly);
        const targetCtcMonthly = applyValue(currentCtcMonthly);
        if (targetCtcMonthly < 0) return { ok: false, reason: 'This hike would reduce CTC below zero.' };

        // Bisecting directly on the GROSS TARGET (not a scale factor) is what lets this
        // reuse `distributeTo` unchanged for both shapes. The bracket is provable rather
        // than a heuristic guess: `ctcForGrossTarget(hi) >= hi` always, because statutory
        // add-ons are never negative — so `hi = targetCtcMonthly` alone already guarantees
        // `ctcForGrossTarget(hi) >= targetCtcMonthly`, and CTC is monotonic non-decreasing
        // in the gross target for either distribution shape (raising one component or all
        // of them can only raise, never lower, total gross and the capped statutory
        // add-ons riding on it).
        // `ctcForGrossTarget` (and `distributeTo`, which it calls) takes a PARTICIPATING
        // target, not the full package — so the bisection searches over that, and the
        // fixed amount is added back in once, after, to get the FULL target this branch
        // must return (matching what the `base === 'gross'` branch above already holds).
        let lo = 0;
        let hi = Math.max(targetCtcMonthly, currentGrossMonthly);
        let bisectedParticipatingGross = hi;
        for (let i = 0; i < 40; i += 1) {
            const mid = (lo + hi) / 2;
            const ctc = ctcForGrossTarget(mid);
            if (ctc > targetCtcMonthly) hi = mid; else lo = mid;
            bisectedParticipatingGross = mid;
            if (Math.abs(ctc - targetCtcMonthly) < 0.01) break;
        }

        // Converged onto the wrong number (a structure dominated by caps can plateau) —
        // say so rather than silently return a hike that under- or overshoots the CTC it
        // claims. Same guard `deriveCtcBreakup`'s own anchor search applies above.
        if (Math.abs(ctcForGrossTarget(bisectedParticipatingGross) - targetCtcMonthly) > 1) {
            return {
                ok: false,
                reason: 'This CTC target could not be matched with the current structure — try a smaller hike, "on Gross" instead, or a different balancing component.',
            };
        }
        targetGrossMonthly = bisectedParticipatingGross + fixedGrossMonthly;
    }

    if (targetGrossMonthly < 0) return { ok: false, reason: 'This hike would reduce salary below zero.' };
    const targetParticipatingGross = targetGrossMonthly - fixedGrossMonthly;
    if (targetParticipatingGross < 0) {
        return {
            ok: false,
            reason: 'This hike would need a negative amount among the non-excluded components — exclude fewer components, or use a smaller hike.',
        };
    }

    const revisedEarnings = distributeTo(targetParticipatingGross);
    if (revisedEarnings.some(c => c.monthly < 0)) {
        return { ok: false, reason: 'The hike produced a negative component amount — pick a different component to carry it.' };
    }

    const components = [...revisedEarnings, ...fixedEarnings, ...deductions];
    const breakup = await breakupFromComponents({ organizationID, components, precomputed });
    if (!breakup.ok) return { ok: false, reason: breakup.reason };

    return {
        ok: true,
        components,
        targetMonthlyBase: Math.round(targetGrossMonthly),
        balancingComponentId: usedBalancingComponentId,
        breakup,
    };
};

/**
 * Derive a monthly + annual break-up that totals to `annualCtc`.
 *
 * @returns {Promise<{ok:true, rows, deductions, grossMonthly, grossAnnual, anchor}
 *                  | {ok:false, reason:string}>}
 */
export const deriveCtcBreakup = async ({ organizationID, annualCtc }) => {
    const target = num(annualCtc);
    if (target <= 0) return { ok: false, reason: 'No CTC was supplied, so no break-up can be derived.' };
    if (!organizationID) return { ok: false, reason: 'No organisation, so the salary structure cannot be read.' };

    // The org's own components, falling back to system defaults — the same own-then-system
    // resolution the salary engine uses, so the annexure matches what payroll will produce.
    // Own org → ancestors → system default, deduped by name (utils/salarySetScope.js).
    const sets = await resolveUsableSalarySets(organizationID);

    if (!sets.length) {
        return { ok: false, reason: 'This organisation has no salary components configured, so a break-up cannot be derived.' };
    }

    const anchors = sets.filter(isAnchorCandidate);
    if (!anchors.length) {
        return { ok: false, reason: 'No flat earning component (such as Basic) is configured, so there is nothing to solve for.' };
    }

    // The anchor is the flat earning the most other components are computed FROM — that is
    // Basic in every structure that has one. Deterministic tie-break by name so the same
    // structure always derives the same figures.
    const referenceCount = new Map(anchors.map(a => [String(a._id), 0]));
    for (const s of sets) {
        for (const b of (s.baseComponents || [])) {
            const k = String(b);
            if (referenceCount.has(k)) referenceCount.set(k, referenceCount.get(k) + 1);
        }
    }
    // An explicitly configured balancing component wins outright. The reference-count
    // heuristic below only works when other components are computed FROM a flat earning —
    // on a '% of Total Salary' structure nothing references any of them, every candidate
    // ties at zero, and the remainder lands in whichever allowance sorts first by name.
    // See models/SalarySet.model.js:isBalancingComponent.
    const declaredBalancer = anchors.find(a => a.isBalancingComponent);
    const anchor = declaredBalancer || [...anchors].sort((a, b) => {
        const d = referenceCount.get(String(b._id)) - referenceCount.get(String(a._id));
        return d !== 0 ? d : String(a.name).localeCompare(String(b.name));
    })[0];

    // ── Is this structure actually derivable? ──
    // With one flat earning and NOTHING computed from it, every trial value produces a
    // gross equal to the trial value: the solve "succeeds" by putting the entire CTC into
    // Basic and printing a one-row table dressed up as a break-up. That is the invented
    // annexure this file exists to prevent, so it is refused with an actionable reason.
    const derived = sets.filter(s => !isAnchorCandidate(s) && s.type === 'Earning');
    // A Percentage component keeps its rate in `defaultValue`, a Formula in
    // `formulaConfig.percentage`. Testing only the latter — as this did — declared every
    // Percentage-built structure "has no percentages configured" and refused it outright.
    const derivable = derived.some(s => (
        s.calcType === 'Percentage'
            ? num(s.defaultValue) > 0
            : num(s.formulaConfig?.percentage) > 0
    ));
    if (!derivable) {
        return {
            ok: false,
            reason: 'The salary components for this organisation have no percentages configured '
                + '(for example HRA as a percentage of Basic), so a CTC cannot be split into a break-up. '
                + 'Set the component percentages under Salary Settings, or issue the letter to an employee '
                + 'whose salary master is already set up.',
        };
    }

    // ── The statutory layer, from the org's own config ──
    // `month` is deliberately NOT passed: PT and LWF are month-dependent (the Maharashtra
    // February ₹300, the half-yearly LWF cycle), and an annexure states the ordinary month,
    // not whichever month the letter happens to be issued in.
    // Inherits from the parent when this company has no row of its own — the same
    // resolution payroll uses. See utils/statutoryConfigScope.js for what reading only the
    // exact org silently produced here.
    const statConfig = await resolveStatutoryConfigForOrg(organizationID);
    // The FY is passed EXPLICITLY: `getTaxConfig()` with no argument silently returns the
    // hardcoded fallback constants rather than the Admin-editable per-FY rates, so a TDS
    // figure on the annexure could differ from the one payroll deducts, with nothing to
    // show why. FY runs April–March.
    const now = new Date();
    const fyStart = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    const taxCfg = await getTaxConfig(`${fyStart}-${String((fyStart + 1) % 100).padStart(2, '0')}`)
        .catch(() => null);

    const statutoryFor = (trial) => computeStatutory({
        grossSalary: trial.gross,
        pfBase: computePFBase(trial.breakdown, statConfig?.pfApplyOnComponents),
        config: statConfig,
        taxCfg,
    });

    /** CTC = gross + everything the employer pays on top. This is what we solve against. */
    const ctcFor = (trial) => trial.gross + statutoryFor(trial).totalEmployerStatutory;

    // ── Bisection on the anchor ──
    // CTC is monotonic non-decreasing in the anchor, so a plain bisection converges. The
    // bracket starts at the whole CTC, which always overshoots once anything is derived
    // from the anchor or paid on top of gross.
    const targetMonthly = target / 12;
    let lo = 0;
    let hi = targetMonthly;
    let best = evaluateConverged(sets, anchor._id, hi, statutoryFor);

    for (let i = 0; i < 60; i++) {
        const mid = (lo + hi) / 2;
        const trial = evaluateConverged(sets, anchor._id, mid, statutoryFor);
        const ctc = ctcFor(trial);
        if (ctc > targetMonthly) hi = mid; else lo = mid;
        best = trial;
        if (Math.abs(ctc - targetMonthly) < 0.01) break;
    }

    // A '% of Total Salary' structure that allocates 100% or more of its own total has no
    // finite solution. Refused with its own reason rather than folded into the "cannot
    // produce this exact CTC" message below, which would send HR to check component LIMITS
    // when the actual problem is the percentages summing past 100.
    if (best.unconverged) {
        return {
            ok: false,
            reason: 'The "% of Total Salary" components for this organisation allocate 100% or more '
                + 'of the total between them, so no break-up can balance. Reduce them under Salary '
                + 'Settings so they leave room for the remaining components.',
        };
    }

    const ctcMonthly = ctcFor(best);

    // Converged onto the wrong number (a structure dominated by caps can plateau) — say so
    // rather than print a table whose rows do not add up to the stated CTC.
    if (Math.abs(ctcMonthly - targetMonthly) > 1) {
        return {
            ok: false,
            reason: 'The configured salary structure cannot produce this exact CTC '
                + `(closest achievable is ${Math.round(ctcMonthly * 12).toLocaleString('en-IN')}). `
                + 'Check the component limits under Salary Settings.',
        };
    }

    // Same tail as the entered-amounts path — one definition of CTC, one statutory layer.
    const out = await finaliseBreakup({
        organizationID,
        rows: best.rows,
        deductions: best.deductions,
        gross: best.gross,
        totalDeductions: best.totalDeductions,
        breakdown: best.breakdown,
    });

    // A MACHINE-READABLE view of the same rows, for callers that have to write the result back
    // into a salary record rather than print it. `finaliseBreakup` shapes rows for an annexure
    // (label + monthly + annual), which is deliberately lossy: it drops the component id, so a
    // caller could only re-match by NAME — and two orgs in a group can share a component name.
    //
    // `inputValue` is the number HR would type into that component's box on the Salary form,
    // which is NOT the same as its rupee amount: a Percentage component's box holds its RATE,
    // a Flat one's holds rupees, and a Formula drives itself off its own config and takes no
    // input at all. Deciding that here keeps one definition of it instead of every caller
    // re-deriving the rule from calcType.
    const byId = new Map(sets.map(s => [String(s._id), s]));
    const components = best.rows.map(r => {
        const cfg = byId.get(String(r.id));
        const calcType = cfg?.calcType || 'Flat';
        const amount = Math.round((Number(r.amount) || 0) * 100) / 100;
        return {
            id: String(r.id),
            name: r.label,
            calcType,
            baseType: cfg?.baseType || 'Components',
            amount,
            inputValue: calcType === 'Percentage' ? (Number(cfg?.defaultValue) || 0)
                : calcType === 'Formula' ? 0
                : amount,
            isBalancingComponent: !!cfg?.isBalancingComponent,
        };
    });

    return { ...out, anchor: anchor.name, components };
};
