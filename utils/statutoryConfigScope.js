import { StatutoryConfig } from '../models/StatutoryConfig.model.js';
import { fetchAncestorOrganizationIds } from './hierarchy.js';

/**
 * statutoryConfigScope.js — "which StatutoryConfig applies to this company?", in ONE place.
 *
 * WHY THIS EXISTS
 * ---------------
 * A group very often registers PF/ESI once, on the parent, and its operating companies carry
 * no row of their own. Payroll has always known that: `findStatutoryConfigWithFallback`
 * (SalaryCalculation.controller.js), mirrored again in utils/tdsReconciliation.js, walks
 * `parentOrganization` until it finds a config.
 *
 * `services/CtcBreakup.service.js` did NOT — it read `findOne({ organizationID })` and
 * stopped. The result was a letter that silently disagreed with the payslip: BiggPocket
 * Fintech has no StatutoryConfig row and inherits the group's (PF on), so payroll deducted
 * ₹1,800 PF and added ₹1,800 employer PF, while every offer / increment letter it issued
 * printed no PF at all and a Total CTC short by the employer's share. Nothing errored — the
 * annexure just quietly described a different package than the one being paid.
 *
 * Resolution order is exact org → nearest ancestor → none, matching every other inheritable
 * setting in the app (see Docs/ROLES_AND_PERMISSIONS.md §2).
 *
 * ⚠️ An org's OWN row wins even when it disables everything. That is a real configuration —
 * Aim Advisory carries `pfEnabled: false` deliberately while its parent has PF on — so
 * "found but disabled" must never fall through to the parent.
 *
 * The two payroll copies named above still have their own inlined walk; they are unchanged
 * here rather than migrated blind, but this is the implementation to converge on.
 */
export const resolveStatutoryConfigForOrg = async (organizationID) => {
    if (!organizationID) return null;

    const own = await StatutoryConfig.findOne({ organizationID }).lean();
    if (own) return own;

    // Nearest-first, so the closest ancestor that actually registered wins.
    const ancestors = await fetchAncestorOrganizationIds(organizationID);
    for (const ancestorId of ancestors) {
        const inherited = await StatutoryConfig.findOne({ organizationID: ancestorId }).lean();
        if (inherited) return inherited;
    }
    return null;
};

export default resolveStatutoryConfigForOrg;
