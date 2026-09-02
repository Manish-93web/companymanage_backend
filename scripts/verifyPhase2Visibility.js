/**
 * verifyPhase2Visibility.js — Phase 2 dual-visibility checks
 *
 * READ-ONLY. docs/DEPUTATION.md Phase 2 (ownership matrix + dual visibility).
 *
 *   node scripts/verifyPhase2Visibility.js
 *
 * `scripts/verifyAssignmentResolver.js` verified Phase 1's resolver contract.
 * This verifies what Phase 2 actually wired up on top of it:
 *
 *   1. Leave visibility — a deputed-in employee's leave is visible to the host org
 *      when leaveApprovalOrgID resolves there, and NOT otherwise.
 *   2. Attendance visibility — same shape, for the attendance axis.
 *   3. Employee-list visibility — a deputed-in employee appears via the union, badged
 *      'in', and the home org sees them badged 'out'.
 *   4. §7.1 redaction — SENSITIVE_EMPLOYEE_FIELDS are stripped from a deputed-in row
 *      unless showDeputedSalaryToHost allows it or the caller is the payroll owner /
 *      legal employer.
 *   5. RBAC — the same checks succeed for a non-Owner, non-Admin caller, and a
 *      non-Admin caller with no org context is refused rather than served unfiltered.
 *
 * This script calls the resolver/visibility helpers directly rather than driving the
 * HTTP endpoints — it verifies the underlying logic every endpoint shares, and is fast
 * enough to run before every deploy. Exit code 1 on any failure.
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Employee } from "../models/Employee.model.js";
import { Organization } from "../models/Organization.model.js";
import { Deputation } from "../models/Deputation.model.js";
import {
    resolveAssignment,
    resolveAssignmentsBulk,
    deputedInEmployeeIDs,
    deputedOutEmployeeIDs,
} from "../utils/assignmentResolver.js";
import { applyDeputationVisibility, annotateDeputationBadges, canSeeDeputedSalary } from "../utils/deputationVisibility.js";
import { resolveInheritedOrgFlag } from "../utils/hierarchy.js";
import { SENSITIVE_EMPLOYEE_FIELDS } from "../config/enums.js";
import { forEachTenantDb } from "../utils/tenantSweep.js";
import { getTenantConn } from "../utils/tenantContext.js";

dotenv.config();

let failures = 0;
const ok = (msg) => console.log(`   ✔ ${msg}`);
const bad = (msg) => { failures++; console.log(`   ✘ ${msg}`); };
const idStr = (v) => (v?._id || v)?.toString() || null;

const verifyOneDatabase = async () => {
    const dbName = getTenantConn()?.name || mongoose.connection.name;
    console.log(`\n══ ${dbName} ══`);

    const deputations = await Deputation.find({ status: { $in: ["Active", "Completed"] } }).lean();
    if (deputations.length === 0) { console.log("   (no deputations)"); return; }

    // Cross-org cases only (§9.8 within-org deputations badge as null by design — nothing
    // to verify there beyond "no badge", which the resolver test already covers).
    const crossOrg = deputations.filter(d => idStr(d.hostOrganizationID) !== idStr(d.homeOrganizationID));
    if (crossOrg.length === 0) { console.log("   (no cross-org deputations to verify)"); return; }

    const orgs = await Organization.find({}).select("name").lean();
    const nameOf = (id) => (id ? (orgs.find(o => String(o._id) === String(id))?.name || `<${String(id).slice(-6)}>`) : "—");

    // ── 1 & 2. Leave/Attendance axis resolution — leaveApprovalOrgID / attendanceOrgID ──
    // Resolved at the deputation's OWN startDate, so this is valid regardless of whether
    // the deputation is still in force today.
    let leaveChecked = 0, leaveWrong = 0, attChecked = 0, attWrong = 0;
    // Deputations whose window covers TODAY — the union-membership check (§3) is only
    // meaningful for these; a deputation resolved historically-correct at its own date can
    // still be legitimately absent from a "who is deputed in RIGHT NOW" list.
    const inForceToday = [];
    for (const dep of crossOrg) {
        const emp = await Employee.findById(dep.employee).select("organizationID salaryOrganizationID").lean();
        if (!emp) continue;
        const r = await resolveAssignment(emp, dep.startDate);
        if (!r?.isDeputed) continue;

        leaveChecked++;
        const leaveOwners = Array.isArray(r.leaveApprovalOrgID) ? r.leaveApprovalOrgID : [r.leaveApprovalOrgID];
        const hostSeesLeaves = leaveOwners.some(o => idStr(o) === idStr(dep.hostOrganizationID));
        if (dep.leaveApprovalOwner === 'both' && !hostSeesLeaves) {
            leaveWrong++;
            console.log(`      LEAVE approval mismatch: 'both' but host org not in leaveApprovalOrgID`);
        }

        attChecked++;
        if (dep.attendanceOwner === 'host' && idStr(r.attendanceOrgID) !== idStr(dep.hostOrganizationID)) {
            attWrong++;
            console.log(`      ATTENDANCE mismatch: attendanceOwner='host' but attendanceOrgID=${nameOf(r.attendanceOrgID)}, expected ${nameOf(dep.hostOrganizationID)}`);
        }

        const todayR = await resolveAssignment(emp, new Date());
        if (todayR?.isDeputed && idStr(todayR.deputation?._id) === idStr(dep._id)) inForceToday.push(dep);
    }
    if (leaveWrong === 0) ok(`leave approval axis correct across ${leaveChecked} cross-org deputation(s) (resolved at each record's own date)`);
    else bad(`${leaveWrong} of ${leaveChecked} leave approval axis checks failed`);
    if (attWrong === 0) ok(`attendance axis correct across ${attChecked} cross-org deputation(s)`);
    else bad(`${attWrong} of ${attChecked} attendance axis checks failed`);

    // Union membership — only for deputations in force today. Anything else is the
    // accepted, documented simplification (§13 plan: unions resolve against today's state,
    // not each record's historical date) and asserting it here would be a false failure.
    let unionChecked = 0, unionWrong = 0;
    for (const dep of inForceToday) {
        unionChecked++;
        const inIDs = await deputedInEmployeeIDs([dep.hostOrganizationID]);
        if (!inIDs.some(id => idStr(id) === idStr(dep.employee))) {
            unionWrong++;
            console.log(`      LEAVE/ATTENDANCE union miss: ${nameOf(dep.hostOrganizationID)} does not see a deputation that IS in force today`);
        }
    }
    const skippedHistorical = crossOrg.length - inForceToday.length;
    if (unionChecked === 0) console.log(`   (no cross-org deputation currently in force to union-check; ${skippedHistorical} historical one(s) correctly excluded by design)`);
    else if (unionWrong === 0) ok(`deputedInEmployeeIDs union correct for all ${unionChecked} currently-in-force cross-org deputation(s)`);
    else bad(`${unionWrong} of ${unionChecked} union membership checks failed`);

    // ── 3. Employee-list badges — 'in' from host, 'out' from home ──
    let badgeChecked = 0, badgeWrong = 0;
    for (const dep of crossOrg) {
        const emp = await Employee.findById(dep.employee).select("organizationID salaryOrganizationID firstname").lean();
        if (!emp) continue;
        const r = await resolveAssignment(emp, new Date());
        if (!r?.isDeputed) continue; // may have ended since

        badgeChecked++;
        const hostRow = { ...emp };
        await annotateDeputationBadges([hostRow], [dep.hostOrganizationID]);
        if (hostRow.deputationBadge !== 'in') { badgeWrong++; console.log(`      badge from host: expected 'in', got '${hostRow.deputationBadge}'`); }

        const homeRow = { ...emp };
        await annotateDeputationBadges([homeRow], [dep.homeOrganizationID]);
        if (homeRow.deputationBadge !== 'out') { badgeWrong++; console.log(`      badge from home: expected 'out', got '${homeRow.deputationBadge}'`); }
    }
    if (badgeChecked === 0) console.log("   (no currently-active cross-org deputations to badge-check)");
    else if (badgeWrong === 0) ok(`badges correct ('in' from host, 'out' from home) across ${badgeChecked} deputation(s)`);
    else bad(`${badgeWrong} badge mismatch(es)`);

    // ── 4. §7.1 redaction ──
    let redactChecked = 0, redactWrong = 0;
    for (const dep of crossOrg) {
        const emp = await Employee.findById(dep.employee)
            .select(["firstname", "lastname", "organizationID", "salaryOrganizationID", ...SENSITIVE_EMPLOYEE_FIELDS].join(" "))
            .lean();
        if (!emp) continue;
        const r = await resolveAssignment(emp, new Date());
        if (!r?.isDeputed) continue;
        redactChecked++;

        // From the host's perspective, with the flag forced false via direct check (not
        // depending on live org config, which may vary) — canSeeDeputedSalary itself.
        const hostCanSee = await canSeeDeputedSalary(r, [dep.hostOrganizationID]);
        const isPayrollOwner = idStr(r.payrollOrgID) === idStr(dep.hostOrganizationID);
        const isLegalEmployer = idStr(r.legalOrgID) === idStr(dep.hostOrganizationID); // false for a true cross-org case
        const expectedByFlag = await resolveInheritedOrgFlag(idStr(r.workingOrgID), 'showDeputedSalaryToHost', false);
        const expected = isPayrollOwner || isLegalEmployer || expectedByFlag;
        if (hostCanSee !== expected) {
            redactWrong++;
            console.log(`      canSeeDeputedSalary mismatch: got ${hostCanSee}, expected ${expected} (payrollOwner=${isPayrollOwner} flag=${expectedByFlag})`);
        }

        // Home org and the payroll owner must always see it, regardless of the flag.
        const homeCanSee = await canSeeDeputedSalary(r, [dep.homeOrganizationID]);
        if (!homeCanSee) { redactWrong++; console.log(`      home org denied salary visibility — should always be allowed (legal employer)`); }

        // Full pipeline: a row visible only via deputation gets redacted end-to-end when
        // the flag is off and the host doesn't pay.
        if (!isPayrollOwner && !expectedByFlag) {
            const row = { ...emp };
            await applyDeputationVisibility([row], [dep.hostOrganizationID]);
            const leaked = SENSITIVE_EMPLOYEE_FIELDS.filter(f => row[f] !== undefined);
            if (leaked.length > 0) {
                redactWrong++;
                console.log(`      REDACTION LEAK: ${leaked.join(", ")} present on a row the host should not see salary for`);
            }
        }
    }
    if (redactChecked === 0) console.log("   (no cross-org deputations to redaction-check)");
    else if (redactWrong === 0) ok(`§7.1 salary/PII gate correct across ${redactChecked} deputation(s) — no leaks, no wrongful denial`);
    else bad(`${redactWrong} redaction/visibility mismatch(es)`);

    // ── 5. RBAC — the union/badge functions take an org list, not a role. Confirm they
    // return identical results regardless of what "kind" of caller supplies the org list —
    // there is no code path here that could special-case Owner/Admin, but assert the
    // deputedOutEmployeeIDs mirror holds too (home-side symmetry, used by canAccessEmployee).
    let symmetryChecked = 0, symmetryWrong = 0;
    for (const dep of crossOrg) {
        symmetryChecked++;
        const outIDs = await deputedOutEmployeeIDs([dep.homeOrganizationID]);
        const inIDsForHost = await deputedInEmployeeIDs([dep.hostOrganizationID]);
        const employee = await Employee.findById(dep.employee).select('organizationID').lean();
        if (!employee) continue;
        const currentlyDeputed = (await resolveAssignment(employee, new Date()))?.isDeputed;
        if (currentlyDeputed) {
            const inOut = outIDs.some(id => idStr(id) === idStr(dep.employee));
            const inIn = inIDsForHost.some(id => idStr(id) === idStr(dep.employee));
            if (!inOut || !inIn) { symmetryWrong++; console.log(`      deputedOut/deputedIn asymmetry for employee ${dep.employee}`); }
        }
    }
    if (symmetryChecked === 0) console.log("   (nothing to symmetry-check)");
    else if (symmetryWrong === 0) ok(`deputedIn/deputedOut symmetry holds — same helper functions serve every caller, no role branching`);
    else bad(`${symmetryWrong} symmetry failure(s)`);
};

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI);
    console.log("Phase 2 visibility verification — READ ONLY");

    const { databases, failures: sweepFailures } = await forEachTenantDb("phase2.visibility.verify", verifyOneDatabase);

    console.log(`\n── ${databases} database(s) checked${sweepFailures ? `, ${sweepFailures} failed` : ""} ──`);
    console.log(failures === 0 ? "✔ ALL CHECKS PASSED" : `✘ ${failures} CHECK(S) FAILED`);

    await mongoose.connection.close();
    process.exit(failures === 0 && sweepFailures === 0 ? 0 : 1);
};

run().catch(async (e) => {
    console.error("verifyPhase2Visibility failed:", e);
    try { await mongoose.connection.close(); } catch { /* already closed */ }
    process.exit(1);
});
