/**
 * Bank file formatters for Indian payroll disbursement.
 * Each function returns a string (CSV) ready for download.
 *
 * NOTE: ICICI/HDFC/SBI layouts below are generic, best-effort NEFT/RTGS bulk-upload
 * shapes — they have not been verified against a bank-issued template (none was
 * available at build time). Treat them as a starting point, not a certified format;
 * confirm against your bank's actual corporate portal spec before a live payout run.
 */

const MONTH_NAMES = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];

// CSV field escaping — wraps in quotes (doubling any embedded quote) whenever the value
// contains a comma, quote, or newline. Without this, a comma anywhere in a name/branch
// silently shifts every column after it.
function csvEscape(value) {
    const s = String(value ?? '');
    if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
}

function csvRow(fields) {
    return fields.map(csvEscape).join(',');
}

// Generic CSV — universal format
export function formatGenericCSV(records, orgName, month, year) {
    const header = csvRow(['Sr No', 'Employee Code', 'Employee Name', 'Bank Name', 'Account Number', 'IFSC Code', 'Branch', 'Net Salary']);
    const rows = records.map((r, i) =>
        csvRow([i + 1, r.empCode, r.name, r.bankName, r.accountNumber, r.ifscCode, r.bankBranch, r.netSalary])
    );
    return [header, ...rows].join('\n');
}

// ICICI CMS format
export function formatICICI(records, orgName, month, year, bankConfig = {}) {
    const header = csvRow(['Payment Type', 'Beneficiary Code', 'Beneficiary Name', 'Beneficiary Account No', 'IFSC Code', 'Amount', 'Debit Account No', 'Payment Ref', 'Email', 'Remarks']);
    const paymentRefSuffix = bankConfig.corporateId ? `/${bankConfig.corporateId}` : '';
    const rows = records.map(r => csvRow([
        'NEFT',
        r.empCode,
        r.name,
        r.accountNumber,
        r.ifscCode,
        r.netSalary,
        bankConfig.debitAccountNumber || '',
        `SAL-${MONTH_NAMES[month - 1]}-${year}${paymentRefSuffix}`,
        r.email || '',
        `Salary ${MONTH_NAMES[month - 1]} ${year}`,
    ]));
    return [header, ...rows].join('\n');
}

// HDFC Smart Hub format
export function formatHDFC(records, orgName, month, year) {
    const header = csvRow(['Beneficiary Name', 'Beneficiary Account No', 'Amount', 'IFSC Code', 'Narration', 'Email']);
    const rows = records.map(r => csvRow([
        r.name, r.accountNumber, r.netSalary, r.ifscCode, `Salary ${MONTH_NAMES[month - 1]} ${year}`, r.email || '',
    ]));
    return [header, ...rows].join('\n');
}

// SBI CMP format
export function formatSBI(records, orgName, month, year) {
    const header = csvRow(['Account Number', 'Beneficiary Name', 'Amount', 'IFSC Code', 'Narration']);
    const rows = records.map(r => csvRow([
        r.accountNumber, r.name, r.netSalary, r.ifscCode, `SAL/${MONTH_NAMES[month - 1]}/${year}`,
    ]));
    return [header, ...rows].join('\n');
}

// ─── Bank-wise grouping ─────────────────────────────────────────────────────────
// employees' bankName is free text (e.g. "ICICI Bank", "HDFC Bank Ltd", "State Bank of
// India") — normalize and match against the banks we have a dedicated formatter for.
// Anything unmatched (typo'd, or a bank without a dedicated format) buckets into
// 'generic' rather than being dropped or guessed at.
const BANK_MATCHERS = [
    { key: 'icici', pattern: /ICICI/i },
    { key: 'hdfc', pattern: /HDFC/i },
    { key: 'sbi', pattern: /\bSBI\b|STATE BANK OF INDIA/i },
];

export function detectBankKey(bankName) {
    const name = String(bankName || '');
    for (const { key, pattern } of BANK_MATCHERS) {
        if (pattern.test(name)) return key;
    }
    return 'generic';
}

export const FORMATTERS_BY_BANK_KEY = {
    generic: formatGenericCSV,
    icici: formatICICI,
    hdfc: formatHDFC,
    sbi: formatSBI,
};

/**
 * Groups records by detected bank and returns one formatted file per group.
 * @returns {{ bankKey: string, filename: string, content: string, count: number }[]}
 */
export function groupRecordsByBank(records, orgName, month, year, bankConfig = {}) {
    const buckets = new Map();
    for (const r of records) {
        const key = detectBankKey(r.bankName);
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(r);
    }

    const filenameLabel = { generic: 'OTHER', icici: 'ICICI', hdfc: 'HDFC', sbi: 'SBI' };
    return [...buckets.entries()].map(([bankKey, groupRecords]) => {
        const formatter = FORMATTERS_BY_BANK_KEY[bankKey];
        const content = formatter(groupRecords, orgName, month, year, bankConfig);
        return {
            bankKey,
            filename: `Salary_${filenameLabel[bankKey]}_${MONTH_NAMES[month - 1]}_${year}.csv`,
            content,
            count: groupRecords.length,
        };
    });
}
