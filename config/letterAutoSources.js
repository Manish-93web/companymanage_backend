/**
 * letterAutoSources.js — the catalog of prompt-field answers a letter can RESOLVE from
 * configuration the company already maintains, instead of asking HR to type again.
 *
 * WHY THIS EXISTS
 * ---------------
 * An Appointment / Fixed-Term letter states working hours and the weekly off as binding
 * terms. Both facts are already configured, per organisation, on the WorkingHours master
 * (Admin → Organization Working Hours), where they drive attendance, LOP and payroll.
 * Asking for them again on the issue form created three problems at once:
 *
 *   1. The typed answer and the configured policy could disagree — and the letter is the
 *      legal document. A company running a 5-day week could issue an appointment letter
 *      saying "Sunday" because that string was the shipped default nobody edited.
 *   2. Those shipped defaults ("9 hours per day, inclusive of a meal break", "Sunday")
 *      were hardcoded business data sitting in seed code — the exact hardcode the letter
 *      engine exists to remove.
 *   3. It is retyping. The value already lives structured elsewhere; a letter should
 *      RESOLVE it, not re-ask for it.
 *
 * PURE ON PURPOSE — no model imports. `LetterType.model.js` validates `autoSource` against
 * AUTO_SOURCE_TOKENS, and the resolver (utils/letterServiceConditions.js) reads the DB; if
 * the token list lived with the resolver, the model would import the models it is imported
 * by. Same shape, and same reason, as config/letterTriggerCatalog.js.
 */

const DAY_ORDER = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** ["1st","3rd"] → "1st and 3rd" · ["2nd","4th","Last"] → "2nd, 4th and Last". */
const joinWords = (parts) => {
    const list = (parts || []).filter(Boolean);
    if (list.length <= 1) return list[0] || '';
    return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
};

/** "09:30" → "9:30 AM". Returns '' for anything that is not an HH:mm string. */
const to12Hour = (hhmm) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
    if (!m) return '';
    const h = Number(m[1]);
    if (!Number.isFinite(h) || h > 23) return '';
    const suffix = h < 12 ? 'AM' : 'PM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${m[2]} ${suffix}`;
};

/**
 * The weekly-off rules as a sentence fragment a letter can print.
 *
 * Deliberately prose, not a day list: the shipped clause reads "Your weekly off will
 * ordinarily be {{weekly_off}}", so "Sunday, and the 2nd and 4th Saturday (half day)" is
 * the correct shape and "Sunday,Saturday" is not. A HALF week-off is named as such —
 * printing it as a plain off day would state a term the company does not actually give.
 */
export const formatWeeklyOffs = (rules = []) => {
    const valid = (Array.isArray(rules) ? rules : []).filter(r => r?.day && DAY_ORDER.includes(r.day));
    if (!valid.length) return '';

    const phrases = valid
        .slice()
        .sort((a, b) => DAY_ORDER.indexOf(a.day) - DAY_ORDER.indexOf(b.day))
        .map((r) => {
            const freq = String(r.frequency || 'All').trim();
            const isEvery = !freq || /^all$/i.test(freq);
            const weeks = isEvery ? '' : joinWords(freq.split(',').map(s => s.trim()).filter(Boolean));
            const base = isEvery ? r.day : `the ${weeks} ${r.day}`;
            return r.offType === 'Half' ? `${base} (half day)` : base;
        });

    // "Sunday and the 2nd and 4th Saturday" runs three conjunctions together and reads as
    // one list of four things. A serial comma before the final "and" separates the two
    // rules from the weeks inside one of them: "Sunday, and the 2nd and 4th Saturday".
    // Only needed when a phrase carries its own "and" — plain "Sunday and Saturday" is
    // better without it.
    if (phrases.length > 1 && phrases.some(p => p.includes(' and '))) {
        return `${phrases.slice(0, -1).join(', ')}, and ${phrases[phrases.length - 1]}`;
    }
    return joinWords(phrases);
};

/**
 * Working hours as a sentence fragment. Every part is conditional, because a company that
 * has not set its clock times must still get a correct (shorter) sentence rather than a
 * sentence with a hole in it — "9 hours per day ( to )" on a legal document is worse than
 * "9 hours per day".
 */
export const formatWorkingHours = (config = {}) => {
    const parts = [];
    const hours = Number(config?.standardWorkingHours);
    if (Number.isFinite(hours) && hours > 0) {
        const shown = Number.isInteger(hours) ? String(hours) : String(hours).replace(/\.?0+$/, '');
        parts.push(`${shown} hours per day`);
    }
    const days = Number(config?.workingDaysPerWeek);
    if (Number.isFinite(days) && days > 0) parts.push(`${days} days a week`);

    const from = to12Hour(config?.dayStartTime);
    const to = to12Hour(config?.dayEndTime);
    const clock = (from && to) ? ` (${from} to ${to})` : '';

    return parts.length ? `${parts.join(', ')}${clock}` : '';
};

/**
 * WHAT EACH `autoSource` TOKEN RESOLVES TO.
 *
 * Keyed by the token a LetterType prompt field declares, NOT by the prompt field's own
 * key — a company that adds its own letter type reuses the same resolved value by
 * declaring the same token, and "working_hours" never becomes a magic string the resolver
 * has to recognise.
 *
 * `label` is what the issue form shows the user as the origin of a value they did not
 * type ("From Working Hours"). `format` receives the resolved WorkingHours config.
 */
export const AUTO_SOURCES = {
    'workingHours.hours':     { label: 'Working Hours', format: formatWorkingHours },
    'workingHours.weeklyOff': { label: 'Working Hours', format: (c) => formatWeeklyOffs(c?.weeklyOffs) },
};

export const AUTO_SOURCE_TOKENS = Object.keys(AUTO_SOURCES);

export const isAutoSource = (token) => AUTO_SOURCE_TOKENS.includes(String(token || ''));

/**
 * Fill in the auto-resolved answer for each prompt field that declares an `autoSource`,
 * keyed by the field's own KEY so the result merges straight into a promptValues object.
 *
 * A field that WAS answered is left alone — a typed answer is a decision, and a resolver
 * that overwrote it would make the form's inputs decorative.
 */
export const applyAutoSourceDefaults = (promptFields = [], promptValues = {}, autoValues = {}) => {
    const out = { ...promptValues };
    for (const f of (Array.isArray(promptFields) ? promptFields : [])) {
        if (!f?.key || !isAutoSource(f.autoSource)) continue;
        const supplied = out[f.key];
        if (supplied !== undefined && supplied !== null && String(supplied).trim() !== '') continue;
        const resolved = autoValues[f.autoSource];
        if (resolved) out[f.key] = resolved;
    }
    return out;
};
