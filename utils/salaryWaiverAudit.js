/**
 * salaryWaiverAudit.js
 *
 * Append-only event capture for discretionary payroll interventions.
 *
 * The problem this solves: SalaryCalculation is mutated in place. `lopDays` is
 * overwritten by an override, `waivedDeductionDates` is REPLACED wholesale on
 * every revise, and the generic Log stores `before: null` on that path. So after
 * the fact nobody can answer "how many days did HR waive, off what baseline, and
 * who did it" — the numbers that produced the decision are simply gone.
 *
 * Usage is a strict pair around the mutation:
 *
 *   const before = snapshotForAudit(calculation);
 *   await applyRevisionToCalculation(calculation, req.body, actorId);
 *   await calculation.save();
 *   recordWaiverAudit(req, calculation, before, { source: "REVISE", params: req.body });
 *
 * recordWaiverAudit is fire-and-forget (never awaited, never throws into the
 * caller) — an audit write must not be able to fail a payroll action.
 */
import { SalaryAuditEvent } from "../models/SalaryAuditEvent.model.js";
import { getModel } from "./modelRegistry.js";

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const iso = (d) => new Date(d).toISOString().split("T")[0];

/** Sum of waived days across a waivedDeductionDates array. */
export const sumWaiveDays = (arr) =>
    (arr || []).reduce((s, w) => s + (Number(w.waiveDays) || 1), 0);

/** Sum of waived rupees across a waivedDeductionDates array. */
export const sumWaiveAmount = (arr) =>
    (arr || []).reduce((s, w) => {
        const a = Number(w.amount);
        return s + (Number.isFinite(a) && a > 0 ? a : 0);
    }, 0);

/**
 * Capture the fields an audit event needs to diff against, BEFORE the mutation.
 * Plain object — deliberately not a full toObject() clone, which would be large
 * and would tempt callers into diffing fields the report never reads.
 */
export const snapshotForAudit = (calc) => ({
    lopDays:              Number(calc.lopDays) || 0,
    autoLopDays:          calc.autoLopDays == null ? null : Number(calc.autoLopDays),
    manualLopDays:        calc.manualLopDays == null ? null : Number(calc.manualLopDays),
    finalPayableSalary:   Number(calc.finalPayableSalary) || 0,
    latePenaltyDeduction: Number(calc.latePenaltyDeduction) || 0,
    waivedLatePenaltySets: Number(calc.waivedLatePenaltySets) || 0,
    // Keyed by ISO date so a re-send of the same waiver set is recognised as
    // "no new waiver" instead of logging a phantom event on every save.
    waivedDateKeys: new Set((calc.waivedDeductionDates || []).map(w => iso(w.date))),
    waivedDays:   sumWaiveDays(calc.waivedDeductionDates),
    waivedAmount: sumWaiveAmount(calc.waivedDeductionDates),
    manualAdjustmentAmount: Number(calc.manualAdjustmentAmount) || 0,
    adjustments: (calc.adjustments || []).map(a => ({
        category: a.category, amount: r2(a.amount), type: a.type, reason: a.reason || "",
    })),
});

/**
 * Resolve the acting principal from the request. Mirrors logger.js: the auth
 * middlewares only decode an id onto req, never a full user object, so the name
 * has to be looked up and snapshotted.
 */
export const resolveAuditActor = async (req) => {
    const actorId = req.AdminId ?? req.HRid ?? req.EMid ?? null;
    const actorModel = req.AdminId ? "Admin" : req.HRid ? "HumanResources" : req.EMid ? "Employee" : "";
    const actorRole  = req.AdminId ? "Admin" : req.HRid ? "HR" : req.EMid ? "Employee" : "";

    let actorName  = req.user ? `${req.user.firstname || ""}${req.user.lastname ? " " + req.user.lastname : ""}`.trim() : "";
    let actorEmail = req.user?.email || "";

    if (actorId && actorModel && (!actorName || !actorEmail)) {
        try {
            const doc = await getModel(actorModel).findById(actorId).select("firstname lastname name email").lean();
            if (doc) {
                actorName  = actorName  || doc.name || `${doc.firstname || ""} ${doc.lastname || ""}`.trim();
                actorEmail = actorEmail || doc.email || "";
            }
        } catch { /* best-effort — an unresolvable name still logs the id */ }
    }
    return { actorId, actorModel, actorName, actorEmail, actorRole };
};

/**
 * Derive and persist the event(s) produced by one revise/bulk/quick action.
 * A single action can produce more than one event (e.g. an override that also
 * waives late penalty), so each intervention type is evaluated independently.
 *
 * @param {object} req    Express request (for actor resolution)
 * @param {object} calc   The SAVED SalaryCalculation document (post-mutation)
 * @param {object} before Result of snapshotForAudit(calc), taken pre-mutation
 * @param {object} opts   { source: "REVISE"|"BULK_LOP"|"QUICK_LOP"|"BULK_REVISE", params }
 */
export const recordWaiverAudit = (req, calc, before, opts = {}) => {
    const { source = "REVISE", params = {} } = opts;

    setImmediate(async () => {
        try {
            const actor = await resolveAuditActor(req);
            const base = {
                organizationID: calc.organizationID,
                calculationID:  calc._id,
                employee:       calc.employee?._id || calc.employee,
                month:          calc.month,
                year:           calc.year,
                source,
                beforeNetPay:   r2(before.finalPayableSalary),
                afterNetPay:    r2(calc.finalPayableSalary),
                salaryImpact:   r2((Number(calc.finalPayableSalary) || 0) - before.finalPayableSalary),
                autoLopDays:    calc.autoLopDays == null ? before.autoLopDays : Number(calc.autoLopDays),
                at:             new Date(),
                ...actor,
            };

            const events = [];

            // ── Manual LOP override ───────────────────────────────────────────
            // Only when this call actually carried an override. A recalculate that
            // re-applies a pre-existing override must not log a fresh decision.
            const sentOverride = params.manualLopDays !== undefined
                && params.manualLopDays !== null
                && Number.isFinite(Number(params.manualLopDays));
            if (sentOverride) {
                const after = Number(calc.lopDays) || 0;
                events.push({
                    ...base,
                    eventType:     "MANUAL_LOP",
                    beforeLopDays: r2(before.lopDays),
                    afterLopDays:  r2(after),
                    // Positive = pay restored. Measured against what the employee
                    // actually carried, which is the figure the actor overrode.
                    lopDaysWaived: r2(before.lopDays - after),
                    reason:        calc.manualLopReason || params.manualLopReason || "",
                });
            }

            // ── Per-date waiver ───────────────────────────────────────────────
            // waivedDates is the COMPLETE desired state, so an unchanged re-send is
            // a no-op, not a waiver. Log only when the date set actually moved.
            if (!sentOverride && Array.isArray(params.waivedDates)) {
                const nowList = calc.waivedDeductionDates || [];
                const added = nowList.filter(w => !before.waivedDateKeys.has(iso(w.date)));
                const removedCount = before.waivedDateKeys.size - (nowList.length - added.length);
                if (added.length || removedCount > 0) {
                    events.push({
                        ...base,
                        eventType:     "DATE_WAIVER",
                        beforeLopDays: r2(before.lopDays),
                        afterLopDays:  r2(Number(calc.lopDays) || 0),
                        lopDaysWaived: r2(sumWaiveDays(nowList) - before.waivedDays),
                        // Full resulting waiver set, not just the delta — each entry
                        // carries its own rupee amount, so the report can total the
                        // waived money straight off the event without re-deriving a rate.
                        waivedDates: nowList.map(w => ({
                            date: w.date, waiveDays: w.waiveDays, reason: w.reason, amount: w.amount,
                        })),
                        reason: added.map(w => w.reason).filter(Boolean).join("; ")
                            || (removedCount > 0 ? "Waiver removed" : ""),
                    });
                }
            }

            // ── Late-penalty waiver ───────────────────────────────────────────
            const setsNow = Number(calc.waivedLatePenaltySets) || 0;
            // waivedLatePenaltySetIndices is the precise form the Revise modal and Bulk Revise
            // send (see applyRevisionToCalculation) — omitting it here silently dropped the
            // audit event for every index-based waiver.
            if (params.waiveLatePenalty !== undefined
                || params.waivedLatePenaltySets !== undefined
                || params.waivedLatePenaltySetIndices !== undefined) {
                if (setsNow !== before.waivedLatePenaltySets) {
                    events.push({
                        ...base,
                        eventType:             "LATE_PENALTY_WAIVER",
                        latePenaltyBefore:     r2(before.latePenaltyDeduction),
                        latePenaltyAfter:      r2(calc.latePenaltyDeduction),
                        latePenaltySetsWaived: setsNow,
                        lopDaysWaived:         0,
                        reason:                params.manualAdjustmentReason || "",
                    });
                }
            }

            // ── Manual (free-form) adjustment amount ──────────────────────────
            // Only when this call actually carried the field, and the saved value
            // genuinely differs from what it was before — a recalculate re-applying
            // a pre-existing amount must not log a fresh decision.
            const sentManualAdj = params.manualAdjustmentAmount !== undefined
                && params.manualAdjustmentAmount !== null
                && Number.isFinite(Number(params.manualAdjustmentAmount));
            if (sentManualAdj) {
                const afterAmt = Number(calc.manualAdjustmentAmount) || 0;
                if (afterAmt !== before.manualAdjustmentAmount) {
                    events.push({
                        ...base,
                        eventType: "MANUAL_ADJUSTMENT",
                        beforeManualAdjustment: r2(before.manualAdjustmentAmount),
                        afterManualAdjustment:  r2(afterAmt),
                        reason: calc.manualAdjustmentReason || params.manualAdjustmentReason || "",
                    });
                }
            }

            // ── Structured (categorized) adjustments ──────────────────────────
            // adjustments[] is the COMPLETE desired state on every call (same as
            // waivedDates above), so an unchanged re-send is a no-op, not a new event.
            if (Array.isArray(params.adjustments)) {
                const nowList = calc.adjustments || [];
                const sameEntry = (a, b) => a.category === b.category && r2(a.amount) === r2(b.amount)
                    && a.type === b.type && (a.reason || "") === (b.reason || "");
                const added = nowList.filter(a => !before.adjustments.some(b => sameEntry(a, b)));
                const removedCount = before.adjustments.filter(b => !nowList.some(a => sameEntry(a, b))).length;
                if (added.length || removedCount > 0) {
                    events.push({
                        ...base,
                        eventType: "STRUCTURED_ADJUSTMENT",
                        adjustmentEntries: nowList.map(a => ({
                            category: a.category, amount: r2(a.amount), type: a.type, reason: a.reason || "",
                        })),
                        reason: added.map(a => a.reason).filter(Boolean).join("; ")
                            || (removedCount > 0 ? "Adjustment removed" : ""),
                    });
                }
            }

            if (!events.length) return;
            await SalaryAuditEvent.insertMany(events, { ordered: false });
        } catch (err) {
            console.error("[salaryWaiverAudit] failed to record event:", err.message);
        }
    });
};
