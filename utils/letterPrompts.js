/**
 * letterPrompts.js — validates the answers HR gives to a letter type's prompt fields.
 *
 * WHY THIS EXISTS
 * ---------------
 * `LetterType.promptFields` declares `required` and `type`, and until now NOTHING checked
 * either. `resolveLetterContext` turns a missing value into `''` and carries on, so a
 * blank `offered_ctc` produced an offer letter with an empty salary — issued, numbered,
 * emailed and filed, with no error anywhere. That is the exact silent-data failure this
 * whole engine's validation rules exist to prevent.
 *
 * Deliberately NOT a generic rules engine: it is a loop over the field list the letter
 * type already declares, reusing `utils/requestCoerce.js` so "a number" and "a boolean"
 * mean the same thing here as everywhere else in the letter APIs.
 */

import { parseBool, numInRange, str } from './requestCoerce.js';

/**
 * Validate and normalise prompt answers against a letter type's declared fields.
 *
 * Values are returned in the shape `resolveLetterContext` expects (which does the
 * currency/date FORMATTING) — this function's job is to prove the answer is present and
 * of the right kind, not to render it.
 *
 * @param {Array}  promptFields — LetterType.promptFields
 * @param {Object} rawValues    — the submitted answers, keyed by field key
 * @returns {{ errors: string[], values: Object, ignored: string[] }}
 */
export const validatePromptValues = (promptFields = [], rawValues = {}) => {
    const errors = [];
    const values = {};
    const fields = Array.isArray(promptFields) ? promptFields : [];

    // An array where an object is expected would otherwise be walked as if it had keys.
    const supplied = (rawValues && typeof rawValues === 'object' && !Array.isArray(rawValues))
        ? rawValues
        : {};
    if (rawValues && supplied !== rawValues) {
        return { errors: ['promptValues must be an object'], values: {}, ignored: [] };
    }

    for (const field of fields) {
        const key = field?.key;
        if (!key) continue;

        const label = field.label || key;
        const type = field.type || 'text';
        const raw = supplied[key];
        const isBlank = raw === undefined || raw === null || String(raw).trim() === '';

        if (isBlank) {
            if (field.required) {
                errors.push(`"${label}" is required`);
                continue;
            }
            // An unanswered optional field must resolve to '' rather than be absent, so
            // the template's {{#if}} collapses the clause instead of printing "undefined".
            values[key] = field.defaultValue ?? '';
            continue;
        }

        switch (type) {
            case 'number':
            case 'currency': {
                // Range is intentionally wide: this guards against "not a number", which is
                // what silently became 0 and printed a ₹0.00 salary. A business ceiling
                // belongs to the company, not to this validator.
                const n = numInRange(raw, 0, Number.MAX_SAFE_INTEGER);
                if (n === null) {
                    errors.push(`"${label}" must be a number`);
                    continue;
                }
                values[key] = n;
                break;
            }
            case 'date': {
                const d = new Date(raw);
                if (Number.isNaN(d.getTime())) {
                    errors.push(`"${label}" must be a valid date`);
                    continue;
                }
                values[key] = d;
                break;
            }
            case 'boolean': {
                const b = parseBool(raw);
                if (b === undefined) {
                    errors.push(`"${label}" must be true or false`);
                    continue;
                }
                values[key] = b;
                break;
            }
            case 'employee': {
                // Stored as an id; the NAME is resolved at render time (VariableResolver),
                // so the letter always prints the person's current name rather than a
                // hand-typed copy of it. Shape-checked here only — existence and org scope
                // are the resolver's and the controller's job, and this function stays pure
                // so it can be proved without a database.
                const v = str(raw).trim();
                if (!/^[a-f\d]{24}$/i.test(v)) {
                    errors.push(`"${label}" must be chosen from the employee list`);
                    continue;
                }
                values[key] = v;
                break;
            }
            case 'salaryComponents': {
                // [{ salarySetId, monthly }] — the amounts HR typed per component. Shape
                // and sign are checked here; that the ids belong to this org, and what the
                // resulting statutory deductions are, is the controller's and the
                // statutory engine's job (this function stays pure and DB-free).
                if (!Array.isArray(raw)) {
                    errors.push(`"${label}" must be a list of salary components`);
                    continue;
                }
                const rows = [];
                let bad = false;
                for (const row of raw) {
                    if (!row || typeof row !== 'object' || Array.isArray(row)) { bad = true; break; }
                    const id = str(row.salarySetId).trim();
                    if (!/^[a-f\d]{24}$/i.test(id)) { bad = true; break; }
                    const amt = Number(row.monthly);
                    // A negative component would quietly reduce gross and understate the
                    // CTC printed on a legal document. 0 is allowed: a component may be
                    // listed at nil for this person.
                    if (!Number.isFinite(amt) || amt < 0) { bad = true; break; }
                    rows.push({ salarySetId: id, monthly: amt });
                }
                if (bad) {
                    errors.push(`"${label}" has an invalid component amount`);
                    continue;
                }
                // A duplicated component would be counted twice in gross.
                if (new Set(rows.map(r => r.salarySetId)).size !== rows.length) {
                    errors.push(`"${label}" lists the same component more than once`);
                    continue;
                }
                if (field.required && !rows.some(r => r.monthly > 0)) {
                    errors.push(`"${label}" needs at least one component amount`);
                    continue;
                }
                values[key] = rows;
                break;
            }
            case 'select': {
                const options = Array.isArray(field.options) ? field.options : [];
                const v = str(raw).trim();
                // An off-list value would print an option the company never configured.
                if (options.length && !options.includes(v)) {
                    errors.push(`"${label}" must be one of: ${options.join(', ')}`);
                    continue;
                }
                values[key] = v;
                break;
            }
            default:
                values[key] = str(raw);
        }
    }

    // Answers to fields this letter type does not declare. Reported rather than silently
    // dropped — a renamed prompt key would otherwise look like it saved fine and then
    // render blank on the letter.
    const declared = new Set(fields.map(f => f?.key).filter(Boolean));
    const ignored = Object.keys(supplied).filter(k => !declared.has(k));

    return { errors, values, ignored };
};

/**
 * WHICH REQUIRED PROMPTS THIS SET OF KEYS CANNOT ANSWER.
 *
 * THE BUG THIS GENERALISES (parent plan, Phase 3): the shipped `relieving` letter type
 * declares `last_working_day` as REQUIRED, and the hook that auto-issued it did not pass
 * that key. Auto-issue therefore failed on EVERY relieving, and because triggers are
 * non-fatal and log to console only, nothing surfaced it. It was found by a live run.
 *
 * The failure is not specific to that field — it is structural: **a hook that cannot
 * supply a required prompt produces a permanently silent auto-issue**, and the operator
 * who bound the event has no way to know. So the check is made first-class, and it is
 * answerable from a KEY LIST alone: the automation console can ask "if this event fires
 * this type, can it possibly work?" statically, before anything has happened, without
 * issuing a letter or waiting for a lifecycle transaction.
 *
 * Blank counts as unsupplied, matching validatePromptValues above — a key present with
 * '' is not an answer to a required field, and treating it as one would let exactly this
 * bug back in through a hook that passes `{ last_working_day: undefined }`.
 *
 * A field carrying a `defaultValue` IS satisfiable, because validatePromptValues falls
 * back to it. That is deliberate: a required field with a default is a required field the
 * company has pre-answered.
 *
 * @param {Array} promptFields — LetterType.promptFields
 * @param {string[]|Object} supplied — the keys a hook can supply, or a promptValues object
 * @returns {Array<{key: string, label: string}>} empty means the binding can fire
 */
export const unsatisfiablePrompts = (promptFields = [], supplied = []) => {
    const fields = Array.isArray(promptFields) ? promptFields : [];

    // Accept either a key list (the static console check) or a live promptValues object
    // (the runtime record) — same question, two callers.
    const answered = new Set(
        Array.isArray(supplied)
            ? supplied.filter(Boolean).map(String)
            : Object.entries(supplied && typeof supplied === 'object' ? supplied : {})
                .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
                .map(([k]) => k),
    );

    return fields
        .filter(f => f?.key && f.required === true)
        .filter(f => !answered.has(f.key) && String(f.defaultValue ?? '').trim() === '')
        .map(f => ({ key: f.key, label: f.label || f.key }));
};
