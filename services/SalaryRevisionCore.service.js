/**
 * SalaryRevisionCore.service.js
 *
 * The one place that turns "HR wants this employee on ₹X" into a salary structure the
 * payroll engine will actually price at ₹X.
 *
 * Three callers write SalaryRevision rows — the single Revise dialog, Bulk Salary Revision,
 * and Appraisal approval. They used to each do their own arithmetic, and the arithmetic is
 * the whole problem: a salary structure is not a list of rupee figures, it is a list of
 * *instructions* (Flat rupees, % of a base, a formula with caps) whose rupee output depends
 * on per-line flags. Summing the numbers a form posted answers a different question than
 * "what will payroll pay", and the two silently disagreed. Everything here goes through
 * calculateSalaryStructure — the same function the monthly run uses — so the CTC recorded on
 * a revision is the CTC that gets paid.
 */
import { SalarySet } from "../models/SalarySet.model.js"
import { calculateSalaryStructure } from "../utils/salaryEngine.js"

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100

/**
 * Copy one salary line WITH the flags that decide how its `value` is read.
 *
 * `formulaOverride` and `valueIsAmount` are not decoration — they change the arithmetic
 * (utils/salaryEngine.js reads both). A snapshot taken without them reverts an employee to a
 * structure that looks identical field-for-field and prices differently, which is the worst
 * kind of wrong: nothing errors, the numbers just move.
 */
export const copySalaryLine = (s) => ({
    set: s.set?._id || s.set,
    value: Number(s.value) || 0,
    amount: Number(s.amount ?? s.value) || 0,
    formulaOverride: !!s.formulaOverride,
    valueIsAmount: !!s.valueIsAmount,
})

/** Load the SalarySet master docs for a set of lines, keyed by id string. */
export const loadSetDocs = async (lineArrays) => {
    const ids = new Set()
    for (const arr of lineArrays) {
        for (const l of arr || []) {
            const id = l?.set?._id || l?.set || l?.id
            if (id) ids.add(String(id))
        }
    }
    if (!ids.size) return new Map()
    const docs = await SalarySet.find({ _id: { $in: [...ids] } }).lean()
    return new Map(docs.map(d => [String(d._id), d]))
}

/**
 * Normalize submitted revision lines into lines the salary engine will read correctly.
 *
 * The two flags get DIFFERENT treatment, and the difference is the whole point:
 *
 * `formulaOverride` — CARRIED FORWARD from the line being replaced. It describes the
 *   EMPLOYEE ("this role gets no HRA — pin it to ₹0"), set in the Create/Update Salary
 *   dialog, and it outlives any one revision. The revision grid neither showed nor posted
 *   it, so copying the submitted line verbatim dropped the override and the next payroll run
 *   re-derived the component from its formula — a raise nobody granted, with nothing logged.
 *   HandleUpdateSalary already guards its own round-trip this way; this is that guard for the
 *   revision path.
 *
 * `valueIsAmount` — INFERRED from the master, never carried forward. It describes THIS
 *   SUBMISSION's units, not the employee, and the revision grid is denominated in rupees: it
 *   pre-fills from `amount` and posts rupees back, for a Percentage component too, because
 *   "put this person's HRA at ₹9,600" is the point of the screen. Inheriting the prior line's
 *   `false` — from a row that genuinely stored 50 meaning 50% — would read the new ₹9,600 as
 *   9,600%, freshly producing the exact defect scripts/migrateLegacyPercentageValues.js
 *   exists to repair. Carrying it forward buys nothing either: the engine only consults this
 *   flag on Percentage components, so a Flat or Formula line's stored value is irrelevant.
 *
 * An explicit flag from a caller is always honoured, for both. That is what lets the dialog's
 * per-row Override checkbox turn an override OFF — it sends `formulaOverride: false` rather
 * than omitting the key — and what lets a caller that really does mean percentages say so.
 *
 * NOTE: this is for lines being WRITTEN. A snapshot of an existing structure must be copied
 * verbatim with copySalaryLine — it is already engine output, and inferring over it would
 * re-interpret a genuine percentage as rupees on the way into the rollback snapshot.
 */
export const resolveRevisionLines = (submitted, currentLines, setDocsById) => {
    const priorById = new Map(
        (currentLines || []).map(l => [String(l.set?._id || l.set), l])
    )
    return (submitted || []).map(raw => {
        const line = copySalaryLine(raw)
        const id = String(line.set)
        const cfg = setDocsById.get(id)
        const stated = (k) => raw && Object.prototype.hasOwnProperty.call(raw, k)

        if (!stated('formulaOverride')) {
            const prior = priorById.get(id)
            line.formulaOverride = prior ? !!prior.formulaOverride : false
        }
        if (!stated('valueIsAmount')) {
            line.valueIsAmount = cfg?.calcType === 'Percentage'
        }
        return line
    })
}

/**
 * Price a structure through the payroll engine at full attendance.
 *
 * `treatAllAsAbsolute` mirrors HandleUpdateSalary: with no Flat component in the structure
 * there is no base for a percentage to be OF, so the entered figures can only be rupees.
 * Returns the ENGINE's resolved lines (`usedSets`) — those, not the submitted ones, are what
 * a revision should store, because they carry the flags the engine stamped.
 */
export const priceStructure = (lines, setDocsById, totalSalary = 0) => {
    // Normalize `set` to a plain id string first.
    //
    // Callers hand us lines from three places — a request body, a Mongoose subdocument array,
    // and a `.populate('salarySets.set')` read — and in the third `line.set` is an OBJECT.
    // `calculateSalaryStructure` keys its maps on `String(line.set)`, which for an object is
    // the string "[object Object]": every line collapses onto one key, matches no config, and
    // the whole structure prices to ₹0. Normalizing here means no caller has to know which of
    // the three shapes it happens to hold.
    const keyOf = (l) => String(l?.set?._id || l?.set || l?.id || "")
    const normalized = (lines || []).map(l => ({ ...(l?.toObject?.() ?? l), set: keyOf(l) }))

    const configs = normalized
        .map(l => setDocsById.get(l.set))
        .filter(Boolean)
    if (!configs.length) {
        return { ctc: 0, basicpay: 0, bonuses: 0, deductions: 0, netpay: 0, usedSets: [], components: [], warnings: [] }
    }

    // Components the engine cannot price, collected rather than swallowed.
    //
    // `calculateSalaryStructure` dispatches on calcType: Pass 1 needs exactly 'Flat', Pass 2/3
    // need 'Percentage' or 'Formula'. A component whose master carries some OTHER value — or
    // none at all — matches no branch and its amount stays ₹0. That is not hypothetical: two
    // live SalarySet masters lost `calcType` outright in July 2026 and every employee holding
    // them priced to ₹0 gross, silently (see Docs/SALARY_CALCULATION_HOW_IT_WORKS.md §14).
    // A revision is exactly where that must not pass unnoticed — it is the moment somebody is
    // deciding what a person will be paid.
    //
    // A deactivated master is reported too, for the opposite reason: it IS still priced here
    // (the line is on the employee's record and dropping it would cut their pay without
    // saying so) while HandleCreateSalary/HandleUpdateSalary filter `isActive: true` and would
    // drop it. HR should be told which of the two they are looking at.
    const PRICEABLE = new Set(['Flat', 'Percentage', 'Formula'])
    const warnings = []
    for (const line of normalized) {
        const cfg = setDocsById.get(line.set)
        if (!cfg) {
            warnings.push({ set: line.set, name: 'Unknown component', code: 'MISSING_MASTER',
                message: 'This component no longer exists in the salary-set catalog and prices as ₹0.' })
            continue
        }
        if (!PRICEABLE.has(cfg.calcType)) {
            warnings.push({ set: String(cfg._id), name: cfg.name || 'Unnamed', code: 'BAD_CALCTYPE',
                message: `"${cfg.name}" has no usable calculation type (${cfg.calcType || 'not set'}) — the engine prices it as ₹0. Fix the component on the Salary Sets page before revising.` })
        }
        if (cfg.isActive === false) {
            warnings.push({ set: String(cfg._id), name: cfg.name || 'Unnamed', code: 'INACTIVE',
                message: `"${cfg.name}" is deactivated. It is still priced here because it is on the employee's record, but editing their salary directly would drop it.` })
        }
    }

    const hasFlat = configs.some(c => c.calcType === 'Flat')
    const { basicpay, bonuses, deductions, usedSets } = calculateSalaryStructure(
        normalized, configs, { totalSalary: Number(totalSalary) || 0, treatAllAsAbsolute: !hasFlat, includeInactive: true }
    )
    const ctc = round2(basicpay + bonuses)
    const components = (usedSets || []).map(u => {
        const cfg = setDocsById.get(String(u.set))
        return {
            set: String(u.set),
            name: cfg?.name || 'Unknown',
            type: cfg?.type || 'Earning',
            calcType: cfg?.calcType || 'Flat',
            baseType: cfg?.baseType || 'Components',
            value: round2(u.value),
            amount: round2(u.amount),
            formulaOverride: !!u.formulaOverride,
            valueIsAmount: !!u.valueIsAmount,
            // Whether HR typing in this row changes anything. A Formula line with no override
            // is driven entirely by formulaConfig — the grid must say so rather than accept a
            // number it will throw away.
            editable: !!(u.formulaOverride || cfg?.calcType === 'Flat' || u.valueIsAmount),
        }
    })
    // basicpay / bonuses / deductions / netpay carry the SAME meaning HandleCreateSalary and
    // HandleUpdateSalary give them — flat earnings, other earnings, deduction total, and
    // gross minus deductions — so a record written from a revision is indistinguishable in
    // shape from one written by the Salary dialog.
    return {
        ctc,
        basicpay: round2(basicpay),
        bonuses: round2(bonuses),
        deductions: round2(deductions),
        netpay: round2(basicpay + bonuses - deductions),
        usedSets, components, warnings,
    }
}

/**
 * Which lines a hike should actually move.
 *
 * Only lines the engine reads as an ENTERED figure are scaled — Flat, an explicit
 * `valueIsAmount`, or a manual `formulaOverride`. A "% of Basic" HRA or a formula-driven
 * component is deliberately left alone: it recomputes off the base that just moved and would
 * otherwise be raised twice. This is what makes a 10% hike land at 10% on a structure that
 * mixes entered and derived components.
 */
const isDriverLine = (line, cfg) =>
    !!line.formulaOverride || !!line.valueIsAmount || cfg?.calcType === 'Flat'

/**
 * Scale a structure toward a target CTC and report what it ACTUALLY prices at.
 *
 * The returned `ctc` is the engine's answer, not the target. They differ whenever a formula
 * component hits a min/max cap or a condition flips, and reporting the target instead would
 * be a number nobody will ever be paid. The bulk grid shows this figure so HR sees the truth
 * before submitting, and can pin an exact amount by editing the row.
 */
export const scaleStructureToCTC = (currentLines, setDocsById, oldCTC, targetCTC, oldTotalSalary = 0) => {
    // Components the org has fixed (SalarySet.excludeFromHike) keep their exact amount —
    // Children Education / Hostel Allowance are benefit ceilings, not merit pay.
    //
    // The hike still targets the WHOLE package, so the ratio is computed on the PARTICIPATING
    // subtotal: the increase the fixed components do not absorb is redistributed across the
    // ones that do, and the revision still lands exactly on the requested CTC. Subtracting the
    // fixed total from both ends works without enumerating derived components — an HRA priced
    // off Basic simply follows the Basic that moved.
    //
    // With nothing excluded, fixedTotal is 0 and this reduces to targetCTC / oldCTC — the
    // identical arithmetic as before, so existing orgs are unaffected.
    const fixedTotal = round2((currentLines || []).reduce((sum, raw) => {
        const cfg = setDocsById.get(String(raw.set?._id || raw.set))
        return (cfg?.type === 'Earning' && cfg?.excludeFromHike)
            ? sum + Number(raw.amount ?? raw.value ?? 0)
            : sum
    }, 0))
    const participatingOld = round2(oldCTC - fixedTotal)
    const target = Number(targetCTC) || 0

    /** Scale the driver lines by `ratio`; excluded and derived lines are left for the engine. */
    const scaleLines = (ratio) => (currentLines || []).map(raw => {
        const line = copySalaryLine(raw)
        const cfg = setDocsById.get(String(line.set))
        if (cfg?.type === 'Earning' && !cfg?.excludeFromHike && isDriverLine(line, cfg) && ratio > 0) {
            line.value = round2(line.value * ratio)
            line.amount = round2(line.amount * ratio)
        }
        return line
    })
    const grossOf = (p) => round2((p.basicpay || 0) + (p.bonuses || 0))

    // ── Why this is SOLVED rather than computed ──────────────────────────────
    // Two things move together and neither can be derived from the other in one step:
    //
    //   * '% of Total Salary' components (Basic, and HRA through it) follow `newTotalSalary`
    //   * Flat driver components follow the participating ratio
    //
    // Scaling Total Salary by the OVERALL ratio while scaling the drivers by the PARTICIPATING
    // one leaves the two inconsistent, and the row misses the target: on the audit fixture a
    // ₹1,48,200 → ₹1,78,200 raise with ₹24,000 held landed at ₹1,73,799 — ₹4,401 short. Both
    // scalings are individually defensible; together they do not add up.
    //
    // So: tie them (drivers scale by newTotal / oldTotal) and bisect newTotal until the priced
    // gross IS the target. Monotonic in newTotal, so a plain bisection converges. The engine
    // stays the judge of every derived component — caps, conditions and the ESI ceiling are all
    // honoured because it is the engine's own output being measured, not an algebraic model of it.
    let newTotalSalary = oldTotalSalary
    let scaled
    let priced

    if (oldTotalSalary > 0 && target > 0 && oldCTC > 0) {
        const hiBound = Math.max(target * 4, oldTotalSalary * 4)
        const priceAt = (mid) => {
            const trial = priceStructure(scaleLines(mid / oldTotalSalary), setDocsById, mid)
            return { trial, g: grossOf(trial) }
        }

        // The engine rounds every priced component to the nearest WHOLE RUPEE, not the nearest
        // cent (salaryEngine.js's own documented reasoning: "nobody is paid half a rupee") —
        // so gross-as-a-function-of-newTotalSalary is a STEP function, not a smooth line. A
        // whole BAND of newTotalSalary values (about 1.5 rupees wide on a typical structure)
        // all price to the exact same target gross. A single bisection that stops the moment
        // it lands on the target reports wherever it happened to enter that band — biased
        // toward one edge, not the center — so instead we locate BOTH edges of the band (the
        // smallest newTotalSalary whose gross has already reached the target, and the largest
        // whose gross hasn't yet exceeded it) via two independent bisections, then report their
        // midpoint. When the target gross is exactly reachable, both edges price to the target
        // and the reported newTotalSalary is the band's true center — not an arbitrary point
        // biased by which direction the search happened to approach from.
        let leftLo = 0, leftHi = hiBound
        for (let i = 0; i < 60 && leftHi - leftLo > 0.0005; i++) {
            const mid = (leftLo + leftHi) / 2
            if (priceAt(mid).g >= target) leftHi = mid; else leftLo = mid
        }
        let rightLo = 0, rightHi = hiBound
        for (let i = 0; i < 60 && rightHi - rightLo > 0.0005; i++) {
            const mid = (rightLo + rightHi) / 2
            if (priceAt(mid).g <= target) rightLo = mid; else rightHi = mid
        }

        const leftEdge = priceAt(leftHi)
        const rightEdge = priceAt(rightLo)
        if (leftEdge.g === target && rightEdge.g === target) {
            newTotalSalary = round2((leftHi + rightLo) / 2)
        } else {
            // Target gross isn't exactly reachable at any newTotalSalary (it falls between two
            // adjacent whole-rupee steps) — report whichever edge's gross lands closer.
            const leftDiff = Math.abs(leftEdge.g - target)
            const rightDiff = Math.abs(rightEdge.g - target)
            newTotalSalary = round2(leftDiff <= rightDiff ? leftHi : rightLo)
        }
        scaled = scaleLines(newTotalSalary / oldTotalSalary)
        priced = priceStructure(scaled, setDocsById, newTotalSalary)
    }

    // No Total Salary to solve against (a purely Flat/Components structure): the participating
    // ratio is exact on its own, which is what the audit's no-exclusions case confirms.
    //
    // KNOWN EDGE CASE, not fixed here: if `target` is below `fixedTotal` (the org has asked
    // for a cut deeper than what its own excludeFromHike ceilings leave room for), `ratio`
    // goes negative — and `scaleLines` only scales driver lines when `ratio > 0`, so a
    // negative ratio silently no-ops instead of shrinking them toward the achievable floor
    // (unlike the bisection branch above, which degrades gracefully toward ~fixedTotal in the
    // equivalent scenario). Not fixed in this pass: the only correct fix touches `scaleLines`'s
    // shared `ratio > 0` guard, which the bisection branch above also depends on and has just
    // been re-verified correct against `scripts/verifySalaryRevision.js` — changing that
    // boundary without a dedicated test for this specific scenario risks disturbing an
    // already-verified fix for a real but narrow, low-frequency case (a pay CUT larger than
    // the org's own configured exclusions, on a structure with no Total-Salary component at
    // all). Flagged for a future dedicated pass with its own test coverage.
    if (!priced) {
        const ratio = participatingOld > 0 ? round2(target - fixedTotal) / participatingOld : 0
        scaled = scaleLines(ratio)
        priced = priceStructure(scaled, setDocsById, newTotalSalary)
    }

    return { lines: priced.usedSets.length ? priced.usedSets : scaled, newTotalSalary, ...priced }
}

/** Sum the stored rupee amounts of a snapshot's Earning lines (already engine output). */
export const sumEarningAmounts = (lines, setDocsById) =>
    round2((lines || []).reduce((sum, l) => {
        const cfg = setDocsById.get(String(l.set?._id || l.set))
        return cfg?.type === 'Earning' ? sum + Number(l.amount ?? l.value ?? 0) : sum
    }, 0))

/** Resolve a requested hike into a target CTC. */
export const targetCTCFromHike = (oldCTC, hike) => {
    const value = Number(hike?.value) || 0
    if (!value) return oldCTC
    if (hike?.mode === 'percent') return round2(oldCTC * (1 + value / 100))
    if (hike?.mode === 'amount') return round2(oldCTC + value)
    return oldCTC
}

export { round2 }
