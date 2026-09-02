/**
 * TemplateEngine.service.js
 *
 * Wraps Handlebars with:
 *  - Custom helpers (formatCurrency, formatDate, formatNumber)
 *  - Compiled template caching (reuses existing memoryCache singleton)
 *  - Safe rendering — unknown variables resolve to "" (never throws on missing data)
 *  - Invalid syntax detection before saving
 */

import Handlebars from 'handlebars';
import { memoryCache } from '../utils/cache.js';

// ─── Register custom helpers ──────────────────────────────────────────────────

/**
 * {{formatCurrency value [currency]}}
 * Formats a number as Indian currency by default.
 * Example: {{formatCurrency net_salary}} → ₹58,200.00
 */
Handlebars.registerHelper('formatCurrency', function (value, options) {
    const currency = (typeof options === 'string') ? options : 'INR';
    const num = Number(value || 0);
    try {
        return new Intl.NumberFormat('en-IN', {
            style: 'currency',
            currency,
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
        }).format(num);
    } catch {
        return `₹${num.toFixed(2)}`;
    }
});

/**
 * {{formatDate value [format]}}
 * format: 'long' (default) = "01 April 2026", 'medium' = "01-Apr-2026",
 *         'short' = "01-Apr-26", 'iso' = "2026-04-01"
 * 'medium' is what the built-in payslip view prints for DATE OF JOINING — 'short' clips the
 * year to two digits, which reads as a different date on a document people file for years.
 * Example: {{formatDate joining_date}} → 01 April 2026
 */
Handlebars.registerHelper('formatDate', function (value, options) {
    if (!value) return '';
    const format = (options && options.hash && options.hash.format) ? options.hash.format : 'long';
    const date = new Date(value);
    if (isNaN(date.getTime())) return String(value);

    const monthNames = ['January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'];
    const monthShort = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
        'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const d = String(date.getDate()).padStart(2, '0');
    const m = date.getMonth();
    const y = date.getFullYear();
    const yShort = String(y).slice(2);

    if (format === 'medium') return `${d}-${monthShort[m]}-${y}`;
    if (format === 'short') return `${d}-${monthShort[m]}-${yShort}`;
    if (format === 'iso') return `${y}-${String(m + 1).padStart(2, '0')}-${d}`;
    return `${d} ${monthNames[m]} ${y}`;
});

/**
 * {{formatNumber value}}
 * Formats plain numbers with Indian number formatting.
 * Example: {{formatNumber 1200000}} → 12,00,000
 */
Handlebars.registerHelper('formatNumber', function (value) {
    const num = Number(value || 0);
    return new Intl.NumberFormat('en-IN').format(num);
});

/**
 * {{amount2 value}}
 * Indian-grouped number with exactly 2 decimals and NO currency symbol — 7475.5556 → "7,475.56".
 * This is what the built-in "Default Layout" payslip view prints (Intl 'en-IN', 2 fraction
 * digits, decimal style), so a template porting that layout must format the same way: with
 * formatCurrency the same slip reads "₹7,475.56", and with formatNumber it rounds to "7,476".
 */
Handlebars.registerHelper('amount2', function (value) {
    const num = Number(value || 0);
    try {
        return new Intl.NumberFormat('en-IN', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
        }).format(num);
    } catch {
        return num.toFixed(2);
    }
});

/**
 * {{ifEquals a b}}...{{/ifEquals}}
 * Block helper for equality check.
 */
Handlebars.registerHelper('ifEquals', function (a, b, options) {
    return (a === b) ? options.fn(this) : options.inverse(this);
});

/**
 * {{fixed2 value}}
 * Plain fixed-2-decimal number, NO currency symbol and NO thousand separators.
 * Used by statutory statement layouts (tax slips) that print e.g. "979404.00".
 * Example: {{fixed2 tax.grossTotalIncome}} → 979404.00
 */
Handlebars.registerHelper('fixed2', function (value) {
    return (Number(value) || 0).toFixed(2);
});

/**
 * {{monthName m}} → 'Apr' for 4. Used by the month-wise TDS grid (Apr→Mar).
 */
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
Handlebars.registerHelper('monthName', function (value) {
    const i = Number(value);
    return (i >= 1 && i <= 12) ? MONTH_SHORT[i - 1] : '';
});

// ─── Compile + render ─────────────────────────────────────────────────────────

const CACHE_TTL_MINUTES = 30;

/**
 * Short TTL for renders of content that has no saved version — the letter builder's live
 * preview. Those keys are content-addressed, so every edit mints a NEW key that can never
 * be hit again; at the 30-minute default a single editing session would pin a compiled
 * template per keystroke-debounce in memory, none of them reusable. Two minutes still
 * covers the repeat renders that happen while a user types.
 */
const PREVIEW_CACHE_TTL_MINUTES = 2;

/**
 * Compiles a Handlebars template string, with caching keyed by templateID + versionNumber.
 *
 * @param {string} templateID  — MongoDB _id of the Template document (used as cache key)
 * @param {number} version     — Version number (cache is busted when version changes)
 * @param {string} content     — Raw Handlebars HTML string
 * @param {number} ttlMinutes  — Cache lifetime; short for unsaved previews
 * @returns {HandlebarsTemplateDelegate} compiled template function
 */
const getCompiledTemplate = (templateID, version, content, ttlMinutes = CACHE_TTL_MINUTES) => {
    const cacheKey = `tpl:${templateID}:v${version}`;
    let compiled = memoryCache.get(cacheKey);
    if (compiled) return compiled;

    compiled = Handlebars.compile(content, {
        // Unknown variables resolve to "" — never throw
        strict: false,
        // Prevent access to prototype properties (security)
        allowProtoPropertiesByDefault: false,
        allowProtoMethodsByDefault: false,
    });

    memoryCache.set(cacheKey, compiled, ttlMinutes);
    return compiled;
};

/**
 * Render a template with the provided variable context.
 *
 * @param {string} templateID   — MongoDB _id string (cache key)
 * @param {number} version      — Current version number (cache key)
 * @param {string} content      — Raw Handlebars HTML
 * @param {Object} context      — Resolved variables from VariableResolver
 * @param {Object} [options]
 * @param {boolean} [options.isPreview] — unsaved content: cache briefly, see PREVIEW_CACHE_TTL_MINUTES
 * @returns {{ html: string, errors: string[] }}
 */
export const renderTemplate = (templateID, version, content, context, { isPreview = false } = {}) => {
    const errors = [];
    try {
        const compiled = getCompiledTemplate(
            templateID, version, content,
            isPreview ? PREVIEW_CACHE_TTL_MINUTES : CACHE_TTL_MINUTES,
        );
        const html = compiled(context || {});
        return { html, errors };
    } catch (err) {
        errors.push(err.message);
        return { html: '', errors };
    }
};

/**
 * Validate template syntax without rendering.
 * Used before saving a template to catch syntax errors early.
 *
 * @param {string} content — Raw Handlebars HTML string
 * @returns {{ valid: boolean, error: string|null }}
 */
export const validateTemplateSyntax = (content) => {
    try {
        Handlebars.precompile(content);
        return { valid: true, error: null };
    } catch (err) {
        return { valid: false, error: err.message };
    }
};

/**
 * Bust the compiled template cache for a specific template.
 * Call this after every publish or rollback.
 *
 * @param {string} templateID
 * @param {number} version
 */
export const bustTemplateCache = (templateID, version) => {
    memoryCache.delete(`tpl:${templateID}:v${version}`);
};
