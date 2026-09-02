/**
 * requestCoerce.js — safe coercion of untrusted request input.
 *
 * These four helpers were written three times over (LetterType, DocumentBrandProfile,
 * LetterConfig) in response to the same class of bug: JavaScript's default coercions
 * turn bad input into a plausible-looking WRONG VALUE instead of an error, so the write
 * succeeds, returns 200, and the damage only shows up on a rendered document.
 *
 * Single-sourced here so the three controllers — and the Phase 2 letter builder — cannot
 * drift apart on what "a boolean" or "a number" means.
 */

/**
 * Coerce to string WITHOUT turning null into the literal "null".
 *
 * `String(null)` is the four-character string "null". These values are printed on legal
 * documents (footer notes, address blocks, reference numbers), and a React form clearing
 * a field sends `null` — so the naive version literally printed "null" on letters.
 * `undefined` means "field not being edited" and is gated by callers before they get
 * here; null and '' both mean "clear this field".
 */
export const str = (v) => (v === null || v === undefined ? '' : String(v));

/**
 * Parse a boolean from request input, or `undefined` if it is not unambiguously one.
 *
 * `!!v` is the trap: the STRING "false" is truthy, so a deactivate request sent as
 * `"false"` became a silent no-op ACTIVATE — and skipped the in-use 409 guard on the way.
 *
 * Accepted, because each has exactly one sensible reading:
 *   true / false, "true" / "false" (any case, padded), 1 / 0, "1" / "0"
 * Rejected (→ undefined, so the caller can 400):
 *   "", null, undefined, "on", "yes", "maybe", [], {}
 * "on" is deliberately refused: an HTML checkbox sends it for TRUE and sends nothing at
 * all for false, so accepting it here would only ever encode half the story.
 */
export const parseBool = (v) => {
    if (v === true || v === false) return v;
    if (v === 1 || v === 0) return v === 1;
    if (typeof v === 'string') {
        const s = v.trim().toLowerCase();
        if (s === 'true' || s === '1') return true;
        if (s === 'false' || s === '0') return false;
    }
    return undefined;
};

/**
 * `typeof [] === 'object'`, so a `typeof x !== 'object'` guard happily accepts an ARRAY.
 * Passing `{ numbering: [] }` then produced an empty `$set` — a save that returned 200
 * and changed nothing.
 */
export const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Numeric range check returning `null` for anything that is not a real number in range.
 *
 * `Number(null)`, `Number('')`, `Number(false)` and `Number([])` are all `0`, and
 * `Number.isFinite(0)` is true — so `{ page: { marginsMm: { top: null } } }` used to pass
 * a `0..60` check and write a **0 mm top margin**, printing text to the paper edge with
 * no error. Only a real number, or a non-blank numeric string, counts as a value;
 * everything else is invalid input, not zero.
 */
export const numInRange = (v, min, max) => {
    const usable = typeof v === 'number' || (typeof v === 'string' && v.trim() !== '');
    if (!usable) return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? n : null;
};

/**
 * The one definition of "a valid hex colour" (3- or 6-digit, `#` required) — shared so a
 * future format change (e.g. an 8-digit alpha channel) only has to happen once. Was
 * independently redefined in DocumentBrandProfile.controller.js (write-time validation:
 * reject anything that isn't this or empty) and VariableResolver.service.js (render-time
 * sanitizing: fall back to '' rather than reject) — same regex, two copies, drifting them
 * apart would let a colour validate on save and silently render unstyled on the letter.
 */
export const HEX_COLOR_RE = /^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/;
export const isHexColor = (v) => HEX_COLOR_RE.test(String(v ?? ''));
