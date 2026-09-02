/**
 * LetterNumber.service.js — allocates a letter's reference number.
 *
 * A reference number is printed on a legal document and is unique-indexed per org, so
 * two failure modes matter more than anything else here:
 *
 *  1. DUPLICATES. Two people issuing the same letter type at the same moment must not
 *     get the same number. Allocation is therefore a SINGLE atomic `findOneAndUpdate`
 *     with `$inc` and `upsert` — never read-then-write, which is a race with a
 *     comfortable-looking success on both sides.
 *
 *  2. SILENTLY WRONG FORMAT. `{SEQ}` presence is validated when the letter type is
 *     saved, but the rest of the pattern was not: an unknown token like `{YEAR}` would
 *     have been printed LITERALLY onto the document ("BPFPL/OL/{YEAR}/0042"). Tokens are
 *     therefore whitelisted here and an unknown one is a hard error, not a passthrough.
 *
 * The counter lives in `LetterNumberSeries`, keyed (organizationID, letterTypeKey) —
 * see that model for why it cannot live on the shared LetterType document.
 *
 * See Docs/LETTER_TEMPLATE_ENGINE_PLAN.md §4.1 and Phase 3.
 */

import { LetterNumberSeries } from '../models/LetterNumberSeries.model.js';

/** Tokens a numbering pattern may contain. Anything else is a configuration error. */
export const NUMBERING_TOKENS = ['{PREFIX}', '{FY}', '{YYYY}', '{YY}', '{MM}', '{SEQ}'];

/**
 * Indian financial year label for a date: 1 April – 31 March → "2026-27".
 * Exported for the guard script; the FY boundary is April in every Indian tenant, and
 * the rest of this codebase (tax, statutory) uses the same rule.
 */
export const financialYearLabel = (date) => {
    const y = date.getFullYear();
    const startYear = date.getMonth() >= 3 ? y : y - 1;   // months are 0-indexed; 3 = April
    return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
};

/**
 * The cycle label a counter currently belongs to. When this changes, the counter resets.
 * 'never' returns '' — one continuous series for the life of the organisation.
 */
export const currentCycle = (resetCycle, date) => {
    if (resetCycle === 'fy') return financialYearLabel(date);
    if (resetCycle === 'calendar') return String(date.getFullYear());
    return '';
};

/**
 * Validate a numbering pattern. Returns an array of human-readable errors ([] = valid).
 *
 * Kept separate from formatting so the letter-type controller can reject a bad pattern at
 * SAVE time rather than at issue time — by the time a letter is being issued, refusing it
 * is a much more expensive failure.
 */
export const validateNumberingPattern = (pattern) => {
    const errors = [];
    const p = String(pattern ?? '');

    if (!p.trim()) return ['numbering.pattern is required when numbering is enabled'];
    if (!p.includes('{SEQ}')) {
        errors.push('numbering.pattern must contain {SEQ}, or every letter of this type would get the same reference number');
    }

    const used = p.match(/\{[^}]*\}/g) || [];
    const unknown = [...new Set(used.filter(t => !NUMBERING_TOKENS.includes(t)))];
    if (unknown.length) {
        errors.push(`numbering.pattern contains unknown token(s) ${unknown.join(', ')} — they would be printed literally on the letter. Supported: ${NUMBERING_TOKENS.join(' ')}`);
    }

    // A '/' is fine (it is the Indian convention) but the result also becomes a filename
    // and a URL segment when the PDF materializes, so refuse traversal outright.
    if (p.includes('..')) errors.push('numbering.pattern must not contain ".."');

    return errors;
};

/**
 * Render a pattern with a sequence number.
 * Pure and synchronous so it can be proved without a database.
 */
export const formatReferenceNumber = ({ pattern, prefix = '', seq, padding = 4, date = new Date() }) => {
    const pad = Math.min(Math.max(Number(padding) || 4, 1), 10);
    return String(pattern)
        .replace(/\{PREFIX\}/g, prefix || '')
        .replace(/\{FY\}/g, financialYearLabel(date))
        .replace(/\{YYYY\}/g, String(date.getFullYear()))
        .replace(/\{YY\}/g, String(date.getFullYear() % 100).padStart(2, '0'))
        .replace(/\{MM\}/g, String(date.getMonth() + 1).padStart(2, '0'))
        .replace(/\{SEQ\}/g, String(seq).padStart(pad, '0'))
        // A blank {PREFIX} leaves a leading separator behind ("/OL/2026-27/0001").
        .replace(/^[\/\-_]+/, '')
        .replace(/([\/\-_])\1+/g, '$1');
};

/**
 * Allocate the next reference number for (org, letter type).
 *
 * @param {Object} params
 * @param {string} params.organizationID
 * @param {Object} params.letterType   — the resolved LetterType (key, numbering)
 * @param {string} params.fallbackPrefix — org shortName / letterConfig.referencePrefix
 * @param {Date}   [params.date]
 * @returns {Promise<{ referenceNumber: string, seq: number, cycle: string }>}
 */
export const allocateReferenceNumber = async ({
    organizationID,
    letterType,
    fallbackPrefix = '',
    date = new Date(),
}) => {
    const numbering = letterType?.numbering || {};
    if (numbering.enabled === false) return { referenceNumber: '', seq: 0, cycle: '' };

    const patternErrors = validateNumberingPattern(numbering.pattern);
    if (patternErrors.length) {
        // Refusing here is deliberate: issuing with a broken pattern would put a wrong or
        // duplicate reference on a legal document, which cannot be fixed after delivery.
        throw new Error(`Cannot allocate a reference number — ${patternErrors.join('; ')}`);
    }

    const key = letterType.key;
    const cycle = currentCycle(numbering.resetCycle, date);

    // ONE atomic step. The unique index on (organizationID, letterTypeKey) makes the
    // upsert safe under concurrency: the loser of the insert race retries below.
    //
    // The cycle change is handled in the SAME update by matching on counterCycle:
    //  • a row matching the current cycle   → $inc
    //  • no such row (new org, or the cycle just rolled over) → upsert/reset to 1
    // Splitting these into read-then-decide would let two issuers both "reset" and both
    // take number 1.
    let doc;
    try {
        doc = await LetterNumberSeries.findOneAndUpdate(
            { organizationID, letterTypeKey: key, counterCycle: cycle },
            {
                $inc: { counter: 1 },
                $set: { lastAllocatedAt: date },
                $setOnInsert: { organizationID, letterTypeKey: key, counterCycle: cycle },
            },
            { new: true, upsert: true, setDefaultsOnInsert: true },
        );
    } catch (err) {
        // Duplicate key = a row for this (org, key) exists under a DIFFERENT cycle: the
        // cycle has just rolled over. Reset that row to 1 and stamp the new cycle — again
        // atomically, and guarded on the OLD cycle so only one caller can perform it.
        if (err?.code !== 11000) throw err;

        doc = await LetterNumberSeries.findOneAndUpdate(
            { organizationID, letterTypeKey: key, counterCycle: { $ne: cycle } },
            { $set: { counter: 1, counterCycle: cycle, lastAllocatedAt: date } },
            { new: true },
        );

        // Someone else rolled the cycle over first — take a normal number from the new row.
        if (!doc) {
            doc = await LetterNumberSeries.findOneAndUpdate(
                { organizationID, letterTypeKey: key, counterCycle: cycle },
                { $inc: { counter: 1 }, $set: { lastAllocatedAt: date } },
                { new: true },
            );
        }
        if (!doc) throw new Error('Could not allocate a reference number — please retry');
    }

    const referenceNumber = formatReferenceNumber({
        pattern: numbering.pattern,
        prefix: (numbering.prefix || fallbackPrefix || '').trim(),
        seq: doc.counter,
        padding: numbering.padding,
        date,
    });

    return { referenceNumber, seq: doc.counter, cycle };
};
