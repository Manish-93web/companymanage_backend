/**
 * taxDeclarationEffective.js
 *
 * Single source of truth for "how much of an approved tax declaration actually reduces TDS
 * right now". Approved investment declarations (80C/80D/HRA…) apply PROVISIONALLY while proof
 * is still pending, but they LAPSE once the proof-submission window closes — after that the
 * employer stops honouring the unverified amount and recovers the shortfall over the remaining
 * months (greytHR / Keka style true-up).
 *
 * Kept as one helper so the payroll engine and the arrear TDS re-spread agree exactly.
 */

/**
 * @param {object|null} taxDecl          – TaxDeclaration doc (lean). null ⇒ 0.
 * @param {object|null} statutoryConfig  – org StatutoryConfig (for taxDeclarationWindow.proofCloseDate).
 * @param {Date}        [asOf=new Date()] – evaluation date.
 * @returns {number} effective approved-deduction amount (0 if none / lapsed).
 */
export const effectiveApprovedDeductions = (taxDecl, statutoryConfig, asOf = new Date()) => {
    if (!taxDecl) return 0;

    // 'Proof Pending' = HR approved the amounts but proof docs are not yet verified. Honour the
    // approved amount until the proof window closes; after the close date, drop it (recover TDS).
    // proofCloseDate null/absent ⇒ no deadline ⇒ always honour (legacy behaviour preserved).
    if (taxDecl.status === 'Proof Pending') {
        const close = statutoryConfig?.taxDeclarationWindow?.proofCloseDate;
        if (close && asOf > new Date(close)) return 0;
    }

    return taxDecl.totalApproved || 0;
};
