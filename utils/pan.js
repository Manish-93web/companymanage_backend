/**
 * pan.js — single source of truth for Indian PAN validation.
 *
 * PAN format: 5 letters + 4 digits + 1 letter (e.g. ABCDE1234F).
 * The 4th character encodes the holder type (P = individual, C = company, ...).
 *
 * Previously this regex was inlined in two places in IncomeTaxReport.controller.js.
 * Centralised here so payroll TDS (§206AA higher-rate deduction) and the
 * PAN-compliance audit always agree on what "valid" means.
 */

export const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

/**
 * @param {string} pan
 * @returns {boolean} true only when pan is a well-formed PAN.
 */
export const isValidPAN = (pan) => {
    if (!pan || typeof pan !== "string") return false;
    return PAN_REGEX.test(pan.trim().toUpperCase());
};

/** Normalise a PAN for storage/comparison (trim + uppercase). Returns '' for empty. */
export const normalisePAN = (pan) => (pan || "").toString().trim().toUpperCase();
