/**
 * Node-native tests for the cross-org reporting-manager validator.
 *
 * Runs against a real MongoDB (takes MONGO_URI / MONGODB_URI from env). Creates
 * a disposable org tree + employees with a test prefix, runs assertions, then
 * cleans up. No test framework dependency — uses node:assert + node:test.
 *
 * Run:  node --test tests/crossOrgManagerValidator.test.js
 */

import "dotenv/config";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { Organization } from "../models/Organization.model.js";
import { Employee } from "../models/Employee.model.js";
import { OrganizationType } from "../models/OrganizationType.model.js";
import { validateReportingManagers, validateMatrixManagers, resolveManagerScope } from "../utils/reportingManagerValidator.js";
import { resolveInheritedOrgFlag } from "../utils/hierarchy.js";

const PREFIX = "__xo_test_";
let orgRoot, orgChildA, orgChildB, orgCousin, empA, empB, empHR, orgType;

before(async () => {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
    if (!uri) throw new Error("MONGO_URI / MONGODB_URI must be set for tests.");
    await mongoose.connect(uri);

    orgType = await OrganizationType.findOne({ slug: "standalone" }).lean();
    if (!orgType) throw new Error("Seed OrganizationType (slug=standalone) first.");

    // Tree:   Root (disabled) → ChildA (inherit), ChildB (enabled), Cousin (inherit)
    orgRoot = await Organization.create({ name: `${PREFIX}Root`, description: "t", OrganizationURL: "http://x", OrganizationMail: `${PREFIX}root@x.com`, orgType: orgType._id, allowCrossOrgManagers: false });
    orgChildA = await Organization.create({ name: `${PREFIX}ChildA`, description: "t", OrganizationURL: "http://x", OrganizationMail: `${PREFIX}a@x.com`, orgType: orgType._id, parentOrganization: orgRoot._id });
    orgChildB = await Organization.create({ name: `${PREFIX}ChildB`, description: "t", OrganizationURL: "http://x", OrganizationMail: `${PREFIX}b@x.com`, orgType: orgType._id, parentOrganization: orgRoot._id, allowCrossOrgManagers: true });
    orgCousin = await Organization.create({ name: `${PREFIX}Cousin`, description: "t", OrganizationURL: "http://x", OrganizationMail: `${PREFIX}c@x.com`, orgType: orgType._id, parentOrganization: orgRoot._id });

    empA = await Employee.create({ firstname: "Aman", lastname: "A", email: `${PREFIX}a@x.com`, password: "x", contactnumber: "0000000001", role: "Manager", organizationID: orgChildA._id, empCode: `${PREFIX}A1`, status: "Active" });
    empB = await Employee.create({ firstname: "Bhavna", lastname: "B", email: `${PREFIX}b@x.com`, password: "x", contactnumber: "0000000002", role: "Employee", organizationID: orgChildB._id, empCode: `${PREFIX}B1`, status: "Active" });
    empHR = await Employee.create({ firstname: "Hira", lastname: "H", email: `${PREFIX}hr@x.com`, password: "x", contactnumber: "0000000003", role: "HR", organizationID: orgChildB._id, empCode: `${PREFIX}H1`, status: "Active" });
});

after(async () => {
    await Employee.deleteMany({ email: new RegExp(`^${PREFIX}`) });
    await Organization.deleteMany({ name: new RegExp(`^${PREFIX}`) });
    await mongoose.disconnect();
});

test("resolveInheritedOrgFlag: own explicit value wins", async () => {
    const v = await resolveInheritedOrgFlag(orgChildB._id, "allowCrossOrgManagers", false);
    assert.equal(v, true);
});

test("resolveInheritedOrgFlag: inherit from ancestor when null", async () => {
    // ChildA is null → walks up to Root (false)
    const v = await resolveInheritedOrgFlag(orgChildA._id, "allowCrossOrgManagers", false);
    assert.equal(v, false);
});

test("resolveManagerScope: Employee role + flag disabled → self + ancestors only", async () => {
    const scope = await resolveManagerScope(orgChildA._id, "Employee");
    assert.equal(scope.crossOrgEnabled, false);
    assert.equal(scope.scopeReason, "default");
});

test("resolveManagerScope: Employee role + flag enabled → entire tree", async () => {
    const scope = await resolveManagerScope(orgChildB._id, "Employee");
    assert.equal(scope.crossOrgEnabled, true);
    assert.equal(scope.scopeReason, "policy-enabled");
    assert.ok(scope.allowedOrgIds.includes(orgCousin._id.toString()), "cousin should be in scope");
});

test("resolveManagerScope: HR role → tree-wide regardless of flag", async () => {
    const scope = await resolveManagerScope(orgChildA._id, "HR");
    assert.equal(scope.crossOrgEnabled, true);
    assert.equal(scope.scopeReason, "hr-central");
});

test("validateReportingManagers: rejects cross-org manager when flag disabled", async () => {
    // Cousin employee (flag inherited false) trying to use empA (in ChildA) as manager → reject
    const r = await validateReportingManagers({
        managerIds: [empA._id.toString()],
        employeeOrgId: orgCousin._id,
        employeeRole: "Employee",
    });
    assert.equal(r.valid, false);
    assert.ok(r.errors.join(" ").includes("outside the allowed organization scope"));
});

test("validateReportingManagers: accepts cross-org manager when flag enabled", async () => {
    // ChildB has flag enabled → empA (ChildA) may manage ChildB employees
    const r = await validateReportingManagers({
        managerIds: [empA._id.toString()],
        employeeOrgId: orgChildB._id,
        employeeRole: "Employee",
    });
    assert.equal(r.valid, true, r.errors.join(" "));
    assert.equal(r.crossOrgAssignments.length, 1);
});

test("validateReportingManagers: HR target gets tree-wide scope even with flag off at root", async () => {
    // HR employee in ChildA (inherits root=false) trying to use HR (empHR in ChildB) — cross org but HR override applies
    const r = await validateReportingManagers({
        managerIds: [empHR._id.toString()],
        employeeOrgId: orgChildA._id,
        employeeRole: "HR",
    });
    assert.equal(r.valid, true, r.errors.join(" "));
});

test("validateReportingManagers: HR target rejects Manager candidates (only HR/Admin allowed)", async () => {
    const r = await validateReportingManagers({
        managerIds: [empA._id.toString()], // empA is Manager
        employeeOrgId: orgChildA._id,
        employeeRole: "HR",
    });
    assert.equal(r.valid, false);
    assert.ok(r.errors.join(" ").includes("not eligible"));
});

test("validateReportingManagers: self-assignment rejected", async () => {
    const r = await validateReportingManagers({
        managerIds: [empA._id.toString()],
        employeeOrgId: empA.organizationID,
        employeeRole: empA.role,
        selfEmployeeId: empA._id,
    });
    assert.equal(r.valid, false);
    assert.ok(r.errors.join(" ").includes("own reporting manager"));
});

test("validateReportingManagers: circular chain rejected", async () => {
    // Make empA report to empB, then try to make empB report to empA → cycle
    await Employee.findByIdAndUpdate(empA._id, { $set: { reportingManagerIDs: [empB._id] } });
    const r = await validateReportingManagers({
        managerIds: [empA._id.toString()],
        employeeOrgId: empB.organizationID,
        employeeRole: empB.role,
        selfEmployeeId: empB._id,
    });
    await Employee.findByIdAndUpdate(empA._id, { $set: { reportingManagerIDs: [] } });
    assert.equal(r.valid, false);
    assert.ok(r.errors.join(" ").includes("circular"));
});

test("validateMatrixManagers: always tree-wide regardless of flag", async () => {
    // ChildA (flag off) employee with matrix manager in Cousin org — same tree, should pass
    const cousinMgr = await Employee.create({ firstname: "CM", lastname: "M", email: `${PREFIX}cm@x.com`, password: "x", contactnumber: "0000000099", role: "Manager", organizationID: orgCousin._id, empCode: `${PREFIX}CM`, status: "Active" });
    try {
        const r = await validateMatrixManagers({
            managerIds: [cousinMgr._id.toString()],
            employeeOrgId: orgChildA._id,
        });
        assert.equal(r.valid, true, r.errors.join(" "));
        assert.equal(r.crossOrgAssignments.length, 1);
    } finally {
        await Employee.findByIdAndDelete(cousinMgr._id);
    }
});
