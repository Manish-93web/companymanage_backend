/**
 * Bank file formatters for Indian payroll disbursement.
 * Each function returns a string (CSV/fixed-width) ready for download.
 */

// Generic CSV — universal format
export function formatGenericCSV(records, orgName, month, year) {
    const header = 'Sr No,Employee Code,Employee Name,Bank Name,Account Number,IFSC Code,Branch,Net Salary';
    const rows = records.map((r, i) =>
        `${i+1},${r.empCode},${r.name},${r.bankName},${r.accountNumber},${r.ifscCode},${r.bankBranch},${r.netSalary}`
    );
    return [header, ...rows].join('\n');
}

// ICICI CMS format
export function formatICICI(records, orgName, month, year) {
    const MONTH_NAMES = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
    const paymentDate = new Date().toLocaleDateString('en-GB').split('/').join('');
    const header = 'Payment Type,Beneficiary Code,Beneficiary Name,Beneficiary Account No,IFSC Code,Amount,Debit Account No,Payment Ref,Email,Remarks';
    const rows = records.map(r =>
        `NEFT,${r.empCode},${r.name},${r.accountNumber},${r.ifscCode},${r.netSalary},,SAL-${MONTH_NAMES[month-1]}-${year},,Salary ${MONTH_NAMES[month-1]} ${year}`
    );
    return [header, ...rows].join('\n');
}

// HDFC Smart Hub format
export function formatHDFC(records, orgName, month, year) {
    const MONTH_NAMES = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
    const header = 'Beneficiary Name,Beneficiary Account No,Amount,IFSC Code,Narration,Email';
    const rows = records.map(r =>
        `${r.name},${r.accountNumber},${r.netSalary},${r.ifscCode},Salary ${MONTH_NAMES[month-1]} ${year},`
    );
    return [header, ...rows].join('\n');
}

// SBI CMP format
export function formatSBI(records, orgName, month, year) {
    const MONTH_NAMES = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
    const header = 'Account Number,Beneficiary Name,Amount,IFSC Code,Narration';
    const rows = records.map(r =>
        `${r.accountNumber},${r.name},${r.netSalary},${r.ifscCode},SAL/${MONTH_NAMES[month-1]}/${year}`
    );
    return [header, ...rows].join('\n');
}
