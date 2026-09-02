/**
 * fixVimalKumarLatePenaltyWaiver.js — one-off: recalculate Vimal Kumar's July 2026 salary
 * through the ACTUAL HandleCalculateMonthlySalary controller (now that salaryEngine.js's
 * late-penalty-waiver → finalPayableSalary bug is fixed), so his stored finalPayableSalary
 * picks up the ₹2,387.12 (8 fully-waived late-penalty sets) that was silently still being
 * deducted despite waivedLatePenalty:true / waivedLatePenaltySetIndices:[0..7].
 *
 * node scripts/fixVimalKumarLatePenaltyWaiver.js
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { HandleCalculateMonthlySalary } from '../controllers/SalaryCalculation.controller.js';
import { SalaryCalculation } from '../models/SalaryCalculation.model.js';
// Populated by the controller (employee.department/.designation) but never imported by it
// directly — normally registered as a side effect of the full server.js import graph.
import '../models/Department.model.js';
import '../models/Designation.model.js';

const CALC_ID = '6a6c819e8c87c108de724914';
const EMPLOYEE_ID = '69e35cd96933e009fb6c0e90';

async function main() {
    if (!process.env.MONGODB_URI) { console.error('MONGODB_URI required'); process.exit(1); }
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`Connected to ${mongoose.connection.name}\n`);

    const before = await SalaryCalculation.findById(CALC_ID).lean();
    console.log('BEFORE:', {
        finalPayableSalary: before?.finalPayableSalary,
        latePenaltyDeduction: before?.latePenaltyDeduction,
        waivedLatePenalty: before?.waivedLatePenalty,
        waivedLatePenaltySetIndices: before?.waivedLatePenaltySetIndices,
        isLocked: before?.isLocked,
    });

    const req = { body: { employeeID: EMPLOYEE_ID, month: 7, year: 2026 } };
    let statusCode = null, payload = null;
    const res = {
        status(code) { statusCode = code; return this; },
        json(body) { payload = body; return this; },
    };

    await HandleCalculateMonthlySalary(req, res);
    console.log('\nRecalculate response:', statusCode, payload?.success, payload?.message || '');

    const after = await SalaryCalculation.findById(CALC_ID).lean();
    console.log('\nAFTER:', {
        finalPayableSalary: after?.finalPayableSalary,
        latePenaltyDeduction: after?.latePenaltyDeduction,
        waivedLatePenalty: after?.waivedLatePenalty,
        waivedLatePenaltySetIndices: after?.waivedLatePenaltySetIndices,
        netPay: after?.netPay,
        totalEarnings: after?.totalEarnings,
        totalDeductions: after?.totalDeductions,
    });

    await mongoose.disconnect();
}

main().catch(e => { console.error(e); process.exit(1); });
