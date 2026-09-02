/**
 * verifyAuthorizeSelfAccess.js — regression guard for the self-access authorization fix.
 *
 * WHAT THIS PROTECTS
 * ------------------
 * `authorize()` once contained an unconditional "self-access bypass" that read the
 * target user id from the QUERY STRING or BODY and, when it matched the caller's own id,
 * returned next() — skipping the permission check, the ABAC conditions and the hierarchy
 * scope check, on EVERY route using the middleware.
 *
 * Because `VerifyHRorAdminToken` deliberately accepts Employee tokens (that is how a
 * permitted employee reaches payroll screens via RBAC), any authenticated employee
 * holding no permissions could append `?userId=<their own id>` and pass ~104 guarded
 * routes — including `DELETE /admin/organization/delete/:id`.
 *
 * Self-access is now opt-in (`{ allowSelf: true }`), read-only, and reads ROUTE PARAMS
 * only. This script asserts all of that, plus that the Admin/HR fallbacks did not regress.
 *
 * Run: npm run verify:authz
 * Requires no database connection (the assignment lookup is stubbed to "no assignment",
 * i.e. a user with zero permissions — the worst case).
 */
import { PermissionAssignment } from '../models/PermissionAssignment.model.js';

PermissionAssignment.findOne = () => ({ populate: async () => null });
const { authorize } = await import('../middlewares/authorizePermission.js');

let failures = 0;
const check = (ok, msg) => { console.log((ok ? '  OK   ' : '  FAIL ') + msg); if (!ok) failures++; };

const EM = '507f1f77bcf86cd799439014';

const run = (mw, req) => new Promise((resolve) => {
    let done = false;
    const res = {
        status(c) { this.code = c; return this; },
        json(body) { if (!done) { done = true; resolve({ outcome: 'denied', code: this.code, body }); } },
    };
    mw({ method: 'GET', originalUrl: '/x', params: {}, query: {}, body: {}, ...req },
        res,
        () => { if (!done) { done = true; resolve({ outcome: 'allowed' }); } });
});

const warnings = [];
const originalWarn = console.warn;
console.warn = (m) => warnings.push(m);

// ── The exploit, in each of its three original forms ──────────────────────────
let r = await run(authorize('ORG_DELETE'), {
    method: 'DELETE', originalUrl: `/api/v1/admin/organization/delete/abc?userId=${EM}`,
    userId: EM, EMid: EM, ORGID: 'org1', query: { userId: EM },
});
check(r.outcome === 'denied' && r.code === 403, 'DELETE organization with ?userId=<self> is denied');

r = await run(authorize('ORG_EDIT'), { method: 'PATCH', userId: EM, EMid: EM, body: { userId: EM } });
check(r.outcome === 'denied', 'body.userId cannot grant self-access');

r = await run(authorize('EMPLOYEE_EDIT'), { method: 'POST', userId: EM, EMid: EM, query: { employeeID: EM } });
check(r.outcome === 'denied', '?employeeID=<self> cannot grant self-access');

// ── The sanctioned opt-in path ────────────────────────────────────────────────
r = await run(authorize('ROLE_MANAGE', { allowSelf: true }), { method: 'GET', userId: EM, EMid: EM, params: { userId: EM } });
check(r.outcome === 'allowed', 'allowSelf + GET + route param grants self-access');

r = await run(authorize('ROLE_MANAGE', { allowSelf: true }), { method: 'DELETE', userId: EM, EMid: EM, params: { userId: EM } });
check(r.outcome === 'denied', 'allowSelf never authorises a mutating method');

r = await run(authorize('ROLE_MANAGE', { allowSelf: true }), { method: 'GET', userId: EM, EMid: EM, query: { userId: EM } });
check(r.outcome === 'denied', 'allowSelf reads route params only, never the query string');

// ── Existing behaviour must not regress ───────────────────────────────────────
r = await run(authorize('ANY'), { userId: 'a1', AdminId: 'a1' });
check(r.outcome === 'allowed', 'Admin with no assignment still passes');

r = await run(authorize('ANY'), { userId: 'h1', HRid: 'h1' });
check(r.outcome === 'allowed', 'HR legacy fallback still passes');

r = await run(authorize('ANY', { allowHRLegacyFallback: false }), { userId: 'h1', HRid: 'h1' });
check(r.outcome === 'denied', 'HR legacy fallback is still suppressible');

// ── Observability ─────────────────────────────────────────────────────────────
console.warn = originalWarn;
check(warnings.some(w => w.includes('self-access denied')),
    'a denied self-request is logged, so a real dependency surfaces instead of a silent 403');

if (failures) {
    console.error(`\n${failures} failure(s) — the self-access authorization guarantee has regressed.`);
    process.exit(1);
}
console.log('\nOK — self-access bypass remains closed; opt-in path and legacy fallbacks intact.');
// Explicit exit: importing the model registry initialises mongoose, which keeps handles
// on the event loop and would otherwise leave this script hanging after a clean pass.
process.exit(0);
