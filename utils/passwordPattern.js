/**
 * Password-pattern expansion for the bulk employee password reset.
 *
 * Lives in its own module (rather than inline in Employee.controller.js) so it can be
 * exercised without a database — the token rules are the part most likely to be wrong, and
 * they are pure string work over a plain employee object.
 *
 * The SERVER is the only implementation: the bulk endpoint's preview (`dryRun: true`) runs
 * this exact function, so what the admin approves on screen is byte-for-byte what gets
 * hashed. A client-side copy would drift the first time either side changed a strip rule.
 */

// Only alphanumerics survive: a firstname like "Ravi Kumar" or "D'Souza" would otherwise
// produce a password containing a space or a quote that the employee cannot reliably type.
export const cleanToken = (v) => String(v ?? "").replace(/[^a-zA-Z0-9]/g, "");

export const PASSWORD_TOKENS = {
    firstname: (e) => cleanToken(e.firstname),
    lastname: (e) => cleanToken(e.lastname),
    empcode: (e) => cleanToken(e.empCode),
    email: (e) => cleanToken(String(e.email || "").split("@")[0]),
    contact4: (e) => String(e.contactnumber || "").replace(/\D/g, "").slice(-4),
    dob: (e) => {
        if (!e.dateOfBirth) return "";
        const d = new Date(e.dateOfBirth);
        if (Number.isNaN(d.getTime())) return "";
        // UTC parts, not local: dates are stored at UTC midnight (see the attendance
        // date-handling convention), so getDate() in IST would roll a DOB back a day.
        return `${String(d.getUTCDate()).padStart(2, "0")}${String(d.getUTCMonth() + 1).padStart(2, "0")}${d.getUTCFullYear()}`;
    },
};

export const BULK_PASSWORD_TOKENS = Object.keys(PASSWORD_TOKENS);

/** Shortest password the single-reset endpoint and the Employee model both accept. */
export const MIN_PASSWORD_LENGTH = 6;

/**
 * Expand a pattern for one employee.
 *
 * @param   {string} pattern   e.g. "{firstName}@123" — tokens are case-insensitive
 * @param   {object} employee  plain object or mongoose doc
 * @returns {{ password: string, missing: string[] }}
 *          `missing` names every token that could not be filled. A row with any entry in it
 *          is rejected by the caller rather than silently shipping "@123" as someone's
 *          password, or leaving a literal "{empCode}" inside it.
 */
export const buildPatternPassword = (pattern, employee) => {
    const missing = [];
    const password = String(pattern).replace(/\{([a-zA-Z0-9]+)\}/g, (whole, rawName) => {
        const resolver = PASSWORD_TOKENS[rawName.toLowerCase()];
        // An unknown token is a typo in the admin's pattern, not missing employee data —
        // name it so the preview says which one, instead of embedding it verbatim.
        if (!resolver) { missing.push(`unknown token {${rawName}}`); return whole; }
        const value = resolver(employee);
        if (!value) missing.push(`{${rawName}} is empty for this employee`);
        return value;
    });
    return { password, missing };
};
