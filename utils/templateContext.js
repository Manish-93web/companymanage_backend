/**
 * templateContext.js — which resolver contexts a Template needs, read the §7.3 way.
 *
 * `Template.category` used to be the only discriminator: the FY-wide tax computation
 * was switched on by `category === 'Tax Slip'`. Phase 1 made `category` optional
 * (default 'Custom') and introduced `Template.letterTypeID` as the real one, so a
 * tax-slip template created through any new path would have carried category 'Custom'
 * and silently rendered blank tax blocks — a 200 OK with a wrong document.
 *
 * The migration rule (plan §7.3) is: read `letterTypeID` first, fall back to
 * `category`. That is exactly what `resolveTemplateContextFlags` does, and it is the
 * only place either discriminator is interpreted.
 *
 * See Docs/LETTER_TEMPLATE_ENGINE_PLAN.md §7.
 */

import { LetterType } from '../models/LetterType.model.js';

/**
 * The legacy `Template.category` values that carry payroll meaning. Single-sourced so
 * the strings exist once; every reader imports them instead of re-typing the literal.
 */
export const LEGACY_PAYROLL_CATEGORIES = {
    salarySlip: 'Salary Slip',
    taxSlip: 'Tax Slip',
};

/**
 * Resolve the optional resolver contexts a template needs.
 *
 * Resolution order (plan §7.3):
 *   1. `letterTypeID` — the LetterType's own `requiresTaxContext` flag decides.
 *   2. `category` — legacy fallback, used when the template has no letterTypeID or
 *      the referenced type no longer exists.
 *
 * @param {Object|null} template — a lean Template document
 * @returns {Promise<{ includeTax: boolean }>}
 */
export const resolveTemplateContextFlags = async (template) => {
    if (template?.letterTypeID) {
        // A missing/deleted type must not silently answer "no tax" — fall through to
        // the legacy category instead, which is what the row was created with.
        const letterType = await LetterType
            .findById(template.letterTypeID)
            .select('requiresTaxContext')
            .lean();

        if (letterType) return { includeTax: !!letterType.requiresTaxContext };
    }

    return { includeTax: template?.category === LEGACY_PAYROLL_CATEGORIES.taxSlip };
};
