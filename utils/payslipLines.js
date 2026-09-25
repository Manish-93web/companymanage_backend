/**
 * payslipLines.js — the ONE composition of a payslip's earning/deduction lines.
 *
 * Two renderers print the same payslip:
 *   • the built-in "Default Layout" React view  → controllers/SalarySlipData.controller.js
 *   • any Template Library payslip template     → services/VariableResolver.service.js
 *
 * They used to compose their rows independently, so the template path silently omitted the
 * lines the controller adds on top of `salarySetsBreakdown` — Absent/LWP, late penalty, loan
 * EMIs, and every statutory deduction (PF / ESI / PT / LWF / TDS) — and reported a different
 * net. One employee's slip therefore showed two different sets of numbers depending on which
 * layout was picked. Both now call this.
 *
 * Rules preserved verbatim from the controller (they are payroll semantics, not formatting):
 *   • Reimbursement rows inside salarySetsBreakdown are skipped — the slip footer prints
 *     reimbursementAmount separately, so keeping them here would double-count.
 *   • Components are de-duplicated by upper-cased name and summed.
 *   • A statutory component is only added when an equivalently-named salary-set deduction
 *     is not already present (companies that configure PF as a set must not see it twice).
 *   • 'without' correction mode drops the Absent/LWP line and pays the full month.
 *   • netSalary = finalPayableSalary (engine-computed, pro-rated) in 'with' mode;
 *     gross − deductions in 'without' mode.
 */

/**
 * @param {Object}      params
 * @param {Object}      params.salaryCalculation — a SalaryCalculation doc (lean or hydrated)
 * @param {Object|null} params.employeeSalary    — Salary master with `salarySets.set` populated.
 *        Only needed for legacy records that predate `salarySetsBreakdown`; pass null otherwise.
 * @param {string}      params.correctionMode    — 'with' (pro-rated) | 'without' (full month)
 * @returns {{earnings: Array<{name:string,amount:number}>,
 *            deductions: Array<{name:string,amount:number}>,
 *            grossSalary: number, totalDeduction: number, netSalary: number,
 *            effectivePaidDays: number, effectiveProRateFactor: number}}
 */
export const buildPayslipLines = ({ salaryCalculation, employeeSalary = null, correctionMode = 'with' }) => {
    const earnings = [];
    const deductions = [];
    let grossSalary = 0;
    let totalDeduction = 0;

    // Use Maps to de-duplicate by name and sum amounts if needed
    const earningsMap = new Map();
    const deductionsMap = new Map();

    // Priority 1: Use the stored breakdown from the calculation itself (Historical Source of Truth)
    if (salaryCalculation.salarySetsBreakdown && salaryCalculation.salarySetsBreakdown.length > 0) {
        for (const item of salaryCalculation.salarySetsBreakdown) {
            // Skip Reimbursement entries — they are rendered separately via reimbursementAmount.
            // Legacy records (pre-fix) stored reimbursement inside salarySetsBreakdown which would
            // double-count it on the payslip (once in EARNINGS and again in the REIMBURSEMENT row).
            if (item.category === 'Reimbursement' || /^Reimbursement\s*\(/i.test(item.name || '')) {
                continue;
            }
            const name = item.name || 'Unknown';
            const computedAmount = item.amount || 0; // Pro-rated/computed amount for this period

            // Resolve master config entry for type fallback
            const masterItem = employeeSalary?.salarySets?.find(s => String(s.set?._id || s.set) === String(item.set));

            // Use the computed amount as the display value.
            // masterValue stores the RAW INPUT (e.g. 40 for HRA at 40%, 12 for PF at 12%) —
            // showing it directly would display the percentage number, not the currency amount.
            // Fall back to masterValue only when amount is genuinely 0 (legacy records).
            let masterVal = item.masterValue;
            if (masterVal == null || masterVal === 0) {
                masterVal = (masterItem?.value || masterItem?.amount) || computedAmount;
            }
            const displayAmount = computedAmount || masterVal;

            // Identify type - prioritize record type, then master config type
            const rawType = item.type || masterItem?.set?.type || "Earning";
            const itemTypeLower = String(rawType).trim().toLowerCase();
            const isEarning = itemTypeLower === 'earning';
            const isDeduction = itemTypeLower === 'deduction';

            // De-duplicate by name (case-insensitive)
            const displayName = name.trim();
            const key = displayName.toUpperCase();

            if (isEarning || (!isEarning && !isDeduction)) { // Default to Earning if unknown
                const existing = earningsMap.get(key) || { amount: 0, originalName: displayName, isComponent: !!item.set };
                earningsMap.set(key, {
                    amount: existing.amount + displayAmount,
                    originalName: displayAmount >= existing.amount ? displayName : existing.originalName,
                    // A row priced from a SalarySet vs one the engine appended (an arrear). Drives
                    // the ordering below; a merged pair counts as a component if either half was.
                    isComponent: existing.isComponent || !!item.set
                });
                grossSalary += displayAmount;
            } else if (isDeduction) {
                const existing = deductionsMap.get(key) || { amount: 0, originalName: displayName };
                deductionsMap.set(key, {
                    amount: existing.amount + displayAmount,
                    originalName: displayAmount >= existing.amount ? displayName : existing.originalName
                });
                totalDeduction += displayAmount;
            }
        }

        // Convert Maps back to arrays.
        //
        // Earnings are ordered ALPHABETICALLY, with synthetic rows (no `set` — an arrear, and
        // anything else the engine appends rather than prices from a component) pinned after
        // them. The breakdown arrives in the engine's pass order — every Flat component, then
        // every Percentage one — which prints Special Allowance above Basic Pay and reads as
        // arbitrary. Mirrored in SalaryPayslipSheet.jsx so the PDF and the screen agree.
        const _byName = (a, b) => String(a.originalName || '').localeCompare(String(b.originalName || ''));
        const _earnRows = Array.from(earningsMap.values());
        earnings.push(...[
            ..._earnRows.filter(d => d.isComponent).sort(_byName),
            ..._earnRows.filter(d => !d.isComponent),
        ].map(data => ({ name: data.originalName, amount: data.amount })));
        deductions.push(...Array.from(deductionsMap.values()).map(data => ({ name: data.originalName, amount: data.amount })));
    }
    // Priority 2: Fallback to employee master record (Legacy / Pre-migration)
    else if (employeeSalary && employeeSalary.salarySets && employeeSalary.salarySets.length > 0) {
        for (const salarySetItem of employeeSalary.salarySets) {
            if (!salarySetItem.set) continue;
            const setDetails = salarySetItem.set;
            const amount = salarySetItem.amount || salarySetItem.value || 0;
            if (amount <= 0) continue;

            if (setDetails.type === 'Earning') {
                earnings.push({ name: setDetails.name, amount: amount });
                grossSalary += amount;
            } else if (setDetails.type === 'Deduction') {
                deductions.push({ name: setDetails.name, amount: amount });
                totalDeduction += amount;
            }
        }
    } else {
        // Priority 3: Bare minimum fallback
        grossSalary = salaryCalculation.netPay;
        earnings.push({
            name: 'Basic Salary',
            amount: salaryCalculation.netPay
        });

        if (salaryCalculation.deduction > 0) {
            deductions.push({
                name: 'Deductions',
                amount: salaryCalculation.deduction
            });
            totalDeduction += salaryCalculation.deduction;
        }
    }

    // Add Overtime Pay if applicable
    if (salaryCalculation.overtimePay > 0) {
        earnings.push({
            name: 'Overtime Pay',
            amount: salaryCalculation.overtimePay
        });
        grossSalary += salaryCalculation.overtimePay;
    }

    // Add Extra Work Pay (Weekly Off & Holiday) if applicable
    const extraWorkPay = (salaryCalculation.weeklyOffWorkingPay || 0) + (salaryCalculation.holidayWorkingPay || 0);
    if (extraWorkPay > 0) {
        earnings.push({
            name: 'Extra Work Pay (Off-Day/Holiday)',
            amount: extraWorkPay
        });
        grossSalary += extraWorkPay;
    }

    // Add Incentives — itemized by type/direction (mirrors SalaryPayslipSheet.jsx's buildRows,
    // the HR-facing composer, so both sides print identical lines). Each Incentive doc stores
    // `amount` positive always; `direction` decides which side of the slip it lands on. The old
    // lump "Monthly Incentive" row (using the NET incentiveAmount) silently dropped every
    // debit-direction entry, and vanished entirely whenever debits outweighed credits for the
    // month (incentiveAmount < 0) — even though that negative amount had already reduced
    // finalPayableSalary, so the printed Earnings − Deductions stopped summing to the printed
    // Net Pay. Falls back to the old lump behavior only for pre-breakdown legacy records.
    // Multiple same-type entries in one month (e.g. weekly commission) either collapse into one
    // summed line or print one line per entry, per the type's snapshotted payslipDisplayMode.
    const groupIncentiveRowsForDisplay = (rows) => {
        const summedGroups = new Map();
        const out = [];
        for (const inc of rows) {
            if (inc.payslipDisplayMode === 'Itemized') { out.push(inc); continue; }
            const key = `${inc.typeName || 'Incentive'}::${inc.direction || 'credit'}`;
            const existing = summedGroups.get(key);
            if (existing) { existing.amount = (existing.amount || 0) + (inc.amount || 0); }
            else { const merged = { ...inc }; summedGroups.set(key, merged); out.push(merged); }
        }
        return out;
    };
    const incentiveRows = groupIncentiveRowsForDisplay(
        Array.isArray(salaryCalculation.incentiveBreakdown) ? salaryCalculation.incentiveBreakdown : []
    );
    if (incentiveRows.length > 0) {
        for (const inc of incentiveRows) {
            const amt = Math.round((inc.amount || 0) * 100) / 100;
            if (amt <= 0) continue;
            const name = inc.typeName || 'Incentive';
            if (inc.direction === 'debit') {
                deductions.push({ name, amount: amt });
                totalDeduction += amt;
            } else {
                earnings.push({ name, amount: amt });
                grossSalary += amt;
            }
        }
    } else if (salaryCalculation.incentiveAmount) {
        const amt = salaryCalculation.incentiveAmount;
        if (amt > 0) {
            earnings.push({ name: 'Monthly Incentive', amount: amt });
            grossSalary += amt;
        } else {
            deductions.push({ name: 'Incentive Deduction', amount: Math.abs(amt) });
            totalDeduction += Math.abs(amt);
        }
    }

    // Add Late Penalty Deduction if applicable — use effective (post-waive) amount
    const rawLatePenalty = salaryCalculation.latePenaltyDeduction || 0;
    const totalOccurrences = salaryCalculation.latePenaltyOccurrences || 0;
    const waivedSets = salaryCalculation.waivedLatePenaltySets || 0;
    const effectiveLatePenalty = totalOccurrences > 0
        ? Math.max(0, (totalOccurrences - waivedSets) / totalOccurrences) * rawLatePenalty
        : rawLatePenalty;
    if (effectiveLatePenalty > 0) {
        deductions.push({
            name: 'Late Coming Penalty',
            amount: Math.round(effectiveLatePenalty * 100) / 100
        });
        totalDeduction += effectiveLatePenalty;
    }

    // Add Loan EMI Deduction if applicable
    if (salaryCalculation.loanBreakdown && salaryCalculation.loanBreakdown.length > 0) {
        for (const loan of salaryCalculation.loanBreakdown) {
            deductions.push({
                name: `Loan EMI (${loan.loanType || 'Loan'})`,
                amount: loan.amount
            });
        }
        totalDeduction += salaryCalculation.loanDeduction;
    } else if (salaryCalculation.loanDeduction > 0) {
        // Fallback for legacy records
        deductions.push({
            name: 'Loan EMI',
            amount: salaryCalculation.loanDeduction
        });
        totalDeduction += salaryCalculation.loanDeduction;
    }

    // Add LWP (Absent Day) Deduction if applicable
    if (correctionMode !== 'without' && salaryCalculation.absentDays > 0) {
        // Calculate the LWP amount = original deduction minus loans, late penalty, and structured deductions
        // Only real salary-set deductions (item.set truthy) — the engine's stored
        // `deduction` field excludes statutory (set:null) rows, so this isolation must too,
        // else the LWP line is understated when statutory is enabled.
        let structuredDeductionsTotal = 0;
        if (salaryCalculation.salarySetsBreakdown && salaryCalculation.salarySetsBreakdown.length > 0) {
            structuredDeductionsTotal = salaryCalculation.salarySetsBreakdown
                .filter(item => String(item.type).toLowerCase() === 'deduction' && item.set)
                .reduce((sum, item) => sum + (item.amount || item.masterValue || 0), 0);
        }
        const lwpAmount = Math.max(0,
            (salaryCalculation.deduction || 0)
            - effectiveLatePenalty
            - (salaryCalculation.loanDeduction || 0)
            - structuredDeductionsTotal
        );
        if (lwpAmount > 0) {
            const absentDays = salaryCalculation.absentDays;
            const label = Number.isInteger(absentDays)
                ? `Absent / LWP (${absentDays} day${absentDays !== 1 ? 's' : ''})`
                : `Absent / LWP (${absentDays} days)`;
            deductions.push({ name: label, amount: Math.round(lwpAmount * 100) / 100 });
            totalDeduction += Math.round(lwpAmount * 100) / 100;
        }
    }

    // ── Statutory deductions (TDS, PF, ESI, PT) ─────────────────────────
    // These are computed by the salary engine and stored in salaryCalculation.statutory.
    // They're already deducted from finalPayableSalary but were never shown as line items —
    // so the "Total Deductions" displayed on the slip was understated and TDS was invisible.
    // Only add a statutory component if it is NOT already present in the salary-set deductions
    // (companies that configure PF as a salary-set component should not see it twice).
    const statutory = salaryCalculation.statutory || {};
    const dedNamesLower = deductions.map(d => (d.name || '').toLowerCase());
    const alreadyHas = (keywords) => keywords.some(kw => dedNamesLower.some(n => n.includes(kw)));

    if ((statutory.pfEmployee || 0) > 0 && !alreadyHas(['pf employee', 'provident fund', 'epf employee'])) {
        deductions.push({ name: 'PF Employee', amount: Math.round(statutory.pfEmployee) });
        totalDeduction += Math.round(statutory.pfEmployee);
    }
    if ((statutory.esiEmployee || 0) > 0 && !alreadyHas(['esi employee', 'esic employee'])) {
        deductions.push({ name: 'ESI Employee', amount: Math.round(statutory.esiEmployee) });
        totalDeduction += Math.round(statutory.esiEmployee);
    }
    if ((statutory.pt || 0) > 0 && !alreadyHas(['professional tax', 'prof tax', ' pt'])) {
        deductions.push({ name: 'Professional Tax', amount: Math.round(statutory.pt) });
        totalDeduction += Math.round(statutory.pt);
    }
    if ((statutory.lwfEmployee || 0) > 0 && !alreadyHas(['labour welfare', 'labor welfare', 'lwf'])) {
        deductions.push({ name: 'Labour Welfare Fund', amount: Math.round(statutory.lwfEmployee) });
        totalDeduction += Math.round(statutory.lwfEmployee);
    }
    if ((statutory.tds || 0) > 0 && !alreadyHas(['income tax', 'tds', 'tax deducted'])) {
        const tdsLabel = statutory.pan206aaApplied
            ? 'Income Tax (TDS) — §206AA Applied'
            : statutory.tdsWasReconciled
                ? 'Income Tax (TDS) — Adjusted'
                : 'Income Tax (TDS)';
        deductions.push({ name: tdsLabel, amount: Math.round(statutory.tds) });
        totalDeduction += Math.round(statutory.tds);
    }

    // ── Structured adjustments + manual adjustment ──────────────────────
    // HR-added corrections via Revise Salary (Arrears/Bonus/Recovery/etc. and a free-form
    // manual amount) were already folded into `finalPayableSalary` server-side, but were never
    // rendered as line items here — so the employee's payslip silently absorbed a correction
    // into the total with no explanation, while the HR-facing SalaryPayslipSheet.jsx (Simple
    // view) already showed it. Mirrored from that component's buildRows() so both agree.
    // isActualsEquivalent: fixed absolute rupee amounts (not a pro-rateable salary component) —
    // the slip's "ACTUAL" column un-pro-rates EARNED amounts to show the full-month contracted
    // figure (see SalarySlipPreview.jsx isActualsBased), which must NOT happen to a flat bonus
    // or recovery or it would inflate/deflate to a number nobody entered.
    const adjustmentRows = Array.isArray(salaryCalculation.adjustments) ? salaryCalculation.adjustments : [];
    for (const adj of adjustmentRows) {
        const amt = Math.round((adj.amount || 0) * 100) / 100;
        if (amt <= 0) continue;
        const row = { name: adj.category || 'Adjustment', amount: amt, isActualsEquivalent: true };
        if (adj.reason) row.reason = adj.reason;
        if (adj.type === 'Earning') {
            earnings.push(row);
            grossSalary += amt;
        } else if (adj.type === 'Deduction') {
            deductions.push(row);
            totalDeduction += amt;
        }
    }
    const manualAdjustment = Math.round((salaryCalculation.manualAdjustmentAmount || 0) * 100) / 100;
    if (manualAdjustment !== 0) {
        const row = { name: 'Manual Adjustment', amount: Math.abs(manualAdjustment), isActualsEquivalent: true };
        if (salaryCalculation.manualAdjustmentReason) row.reason = salaryCalculation.manualAdjustmentReason;
        if (manualAdjustment > 0) {
            earnings.push(row);
            grossSalary += manualAdjustment;
        } else {
            deductions.push(row);
            totalDeduction += Math.abs(manualAdjustment);
        }
    }

    // Calculate net salary based on correction mode
    let netSalary;
    if (correctionMode === 'without') {
        // Without correction: Full salary (gross - deductions incl. statutory, no pro-rating)
        netSalary = grossSalary - totalDeduction;
    } else {
        // With correction: Use the calculated final payable salary (pro-rated)
        netSalary = salaryCalculation.finalPayableSalary;
    }

    // Legacy compatibility: pre-fix records baked reimbursement into both salarySetsBreakdown
    // AND finalPayableSalary. The breakdown filter above strips it from earnings, but
    // finalPayableSalary still has it. Since the slip footer adds reimbursementAmount
    // separately on top of netSalary, subtract it here to avoid double-counting.
    const legacyReimbursementInBreakdown = (salaryCalculation.salarySetsBreakdown || []).some(
        it => it.category === 'Reimbursement' || /^Reimbursement\s*\(/i.test(it.name || '')
    );
    if (legacyReimbursementInBreakdown && (salaryCalculation.reimbursementAmount || 0) > 0) {
        netSalary = Math.round((netSalary - salaryCalculation.reimbursementAmount) * 100) / 100;
    }

    // Paid days: absentDays is correctly updated on both Calculate and Revise, so use it
    // directly — paid days = total days - absent days (present + leaves + weeklyOffs + holidays).
    const totalDaysInMonth = salaryCalculation.totalDaysInMonth || 0;
    const effectivePaidDays = correctionMode === 'without'
        ? totalDaysInMonth
        : (totalDaysInMonth - (salaryCalculation.absentDays || 0));

    // Pro-rate factor for the earnings breakdown — used by the slip to un-prorate EARNED
    // back to the contracted "Actual" figure. Prefer the engine's own componentProrationFactor
    // (the attendanceFactor it actually applied to salarySetsBreakdown[].amount): it only
    // equals presentDays/totalDaysInMonth when the org's LWP deduction basis is 'Full Pay'.
    // A 'Basic Pay'/'Custom' basis leaves components at factor 1 while deducting LWP as its
    // own line — dividing by the day-count ratio there would divide an already-full amount
    // and inflate "Actual" far past the contracted salary. Records calculated before this
    // field existed fall back to the day-count approximation.
    const effectiveProRateFactor = salaryCalculation.componentProrationFactor != null
        ? salaryCalculation.componentProrationFactor
        : effectivePaidDays / (totalDaysInMonth || 1);

    return {
        earnings,
        deductions,
        grossSalary,
        totalDeduction,
        netSalary,
        effectivePaidDays,
        effectiveProRateFactor,
    };
};
