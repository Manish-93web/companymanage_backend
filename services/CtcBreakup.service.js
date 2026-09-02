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
import { StatutoryConfig } from '../models/StatutoryConfig.model.js';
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
const evaluateStructure = (sets, anchorId, anchorMonthly) => {
    const amounts = new Map();
    const rows = [];
    let gross = 0;

    const baseValueOf = (cfg) => {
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
    for (const s of sets) {
        if (s.type !== 'Earning' || isAnchorCandidate(s)) continue;
        let amount = 0;
        const f = s.formulaConfig || {};
        let base = baseValueOf(s);
        for (const sub of (f.subtractComponents || [])) base -= (amounts.get(String(sub)) || 0);
        if (conditionHolds(s, gross)) amount = applyLimits(s, (base * num(f.percentage)) / 100);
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
            const f = s.formulaConfig || {};
            let base = baseValueOf(s);
            for (const sub of (f.subtractComponents || [])) base -= (amounts.get(String(sub)) || 0);
            amount = conditionHolds(s, gross) ? applyLimits(s, (base * num(f.percentage)) / 100) : 0;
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
 * Apply the statutory layer and totalise. Shared by BOTH the entered-amounts path and the
 * derived path so the two can never disagree about what CTC means or which deductions
 * apply — the difference between them is only where the gross components came from.
 */
const finaliseBreakup = async ({ organizationID, rows, deductions, gross, totalDeductions, breakdown, employeeFlags = null }) => {
    const statConfig = await StatutoryConfig.findOne({ organizationID }).lean();
    // The FY is passed EXPLICITLY: `getTaxConfig()` with no argument silently returns the
    // hardcoded fallback constants rather than the Admin-editable per-FY rates, so a TDS
    // figure on the annexure could differ from the one payroll deducts, with nothing to
    // show why. FY runs April–March.
    const now = new Date();
    const fyStart = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    const taxCfg = await getTaxConfig(`${fyStart}-${String((fyStart + 1) % 100).padStart(2, '0')}`)
        .catch(() => null);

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
    const nonZero = (label, monthly) => (monthly > 0 ? [{ label, ...per(monthly) }] : []);

    return {
        ok: true,
        grossMonthly: gross,
        grossAnnual: gross * 12,
        ctcMonthly,
        ctcAnnual: ctcMonthly * 12,
        rows: rows.map(r => ({ label: r.label, ...per(r.amount) })),
        employerContributions: [
            ...nonZero('Employer PF', stat.pfEmployer),
            ...nonZero('PF Admin Charges', stat.pfAdminCharges),
            ...nonZero('EDLI', stat.pfEDLI),
            ...nonZero('Employer ESI', stat.esiEmployer),
            ...nonZero('Employer LWF', stat.lwfEmployer),
        ],
        deductions: [
            ...deductions.map(r => ({ label: r.label, ...per(r.amount) })),
            ...nonZero('Provident Fund', stat.pfEmployee),
            ...nonZero('ESI', stat.esiEmployee),
            ...nonZero('Professional Tax', stat.pt),
            ...nonZero('Labour Welfare Fund', stat.lwfEmployee),
            ...nonZero('TDS', stat.tds),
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
export const breakupFromComponents = async ({ organizationID, components = [], employeeFlags = null }) => {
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

    return finaliseBreakup({ organizationID, rows, deductions, gross, totalDeductions, breakdown, employeeFlags });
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
    const anchor = [...anchors].sort((a, b) => {
        const d = referenceCount.get(String(b._id)) - referenceCount.get(String(a._id));
        return d !== 0 ? d : String(a.name).localeCompare(String(b.name));
    })[0];

    // ── Is this structure actually derivable? ──
    // With one flat earning and NOTHING computed from it, every trial value produces a
    // gross equal to the trial value: the solve "succeeds" by putting the entire CTC into
    // Basic and printing a one-row table dressed up as a break-up. That is the invented
    // annexure this file exists to prevent, so it is refused with an actionable reason.
    const derived = sets.filter(s => !isAnchorCandidate(s) && s.type === 'Earning');
    const derivable = derived.some(s => num(s.formulaConfig?.percentage) > 0);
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
    const statConfig = await StatutoryConfig.findOne({ organizationID }).lean();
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
    let best = evaluateStructure(sets, anchor._id, hi);

    for (let i = 0; i < 60; i++) {
        const mid = (lo + hi) / 2;
        const trial = evaluateStructure(sets, anchor._id, mid);
        const ctc = ctcFor(trial);
        if (ctc > targetMonthly) hi = mid; else lo = mid;
        best = trial;
        if (Math.abs(ctc - targetMonthly) < 0.01) break;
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
    return { ...out, anchor: anchor.name };
};
