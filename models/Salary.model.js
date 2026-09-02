import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";

const SalarySchema = new Schema({
    employee: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        required: true
    },
    basicpay: {
        type: Number,
        required: true
    },
    bonuses: {
        type: Number,
        required: true
    },
    deductions: {
        type: Number,
        required: true
    },
    netpay: {
        type: Number,
        required: true
    },
    totalSalary: {
        type: Number
    },
    // Employer's total cost — gross earnings + employer-side PF/ESI/LWF/admin charges —
    // derived via services/CtcBreakup.service.js so this figure never disagrees with what
    // an offer/appointment letter annexure states for the same components. Null when the
    // org's statutory config couldn't be resolved at save time (e.g. no components priced).
    ctcMonthly: {
        type: Number
    },
    ctcAnnual: {
        type: Number
    },
    // Employee-side statutory lines payroll will deduct (PF/ESI/PT/LWF/TDS), snapshotted by
    // the same CtcBreakup.service.js pricing that fills ctcMonthly. Structural deduction
    // components live in salarySets — these are ONLY the statutory ones, so list columns and
    // the Breakdown modal can show "what payroll will take" without re-pricing per row.
    statutoryDeductions: [{
        _id: false,
        label: { type: String, required: true },
        monthly: { type: Number, required: true }
    }],
    currency: {
        type: String,
        required: true
    },
    // duedate removed as per requirement
    paymentdate: {
        type: Date,
    },
    status: {
        type: String,
        required: true,
        enum: ["Pending", "Delayed", "Paid"],
        default: "Pending",
    },
    salarySets: [{
        set: { type: mongoose.Schema.Types.ObjectId, ref: 'SalarySet', required: true },
        value: { type: Number, required: true },
        amount: { type: Number, required: true },
        // Formula-type components (e.g. HRA = 50% of Basic) normally always recompute from
        // their formula — this flags a per-employee manual override (e.g. HRA forced to 0 for
        // a role that doesn't get one) so calculateSalaryStructure uses `value` as-is instead
        // of recalculating. Meaningless for Flat/Percentage components, which are always
        // user-entered anyway.
        formulaOverride: { type: Boolean, default: false },
        // "`value` on THIS line is already a rupee amount — do not compute it."
        //
        // Before the Total Salary feature was server-side, the Create Salary dialog did the
        // arithmetic in the browser: HR typed a Total and a percentage, and the dialog posted
        // the MULTIPLIED rupee figure as `value` on a Percentage component. So across live
        // records the same calcType 'Percentage' carries two incompatible meanings — a real
        // percentage on some rows, pre-multiplied rupees on others — and nothing on the
        // record said which. The engine only got it right at create time, because the
        // controller happened to pass `totalSalaryLegacy`; every later recompute (monthly
        // payroll, arrears, a plain re-save) read those rupees as a percentage.
        //
        // Mostly that produced a harmless zero — such records have no Flat EARNING, so the
        // percentage base was 0 and computeEmployeeSalaryCore's "recomputed to nothing" guard
        // fell back to the stored figure. Where the record did have a Flat earning there was
        // no guard, and payroll priced the component at value% of it: two live records
        // computed 25.5x and 13x their real gross.
        //
        // Stamped by scripts/migrateLegacyPercentageValues.js, which uses the engine itself as
        // the oracle (see that file). New records never set it: the value they store is always
        // a true percentage.
        valueIsAmount: { type: Boolean, default: false }
    }],
    salaryCalculation: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "SalaryCalculation"
    },
    month: {
        type: Number,
        min: 1,
        max: 12
    },
    year: {
        type: Number
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization"
    }
}, { timestamps: true });

// Index for fetching latest salary
SalarySchema.index({ employee: 1, organizationID: 1 });

export const Salary = tenantModel('Salary', SalarySchema)