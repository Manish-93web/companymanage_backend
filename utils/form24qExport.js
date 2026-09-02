/**
 * form24qExport.js
 *
 * Generates a pipe-delimited text file in the NSDL e-TDS (Form 24Q) format.
 * The output is suitable as a reference document for entering data into NSDL's
 * Return Preparation Utility (RPU), which HR or the company's CA uses to
 * generate the final .fvu file for submission on the TRACES portal.
 *
 * Format: Batch Header (BH) | Challan Detail (CD) | Deductee Detail (DD)
 * Spec:   NSDL Form 24Q Quarterly TDS Return (Section 192)
 *
 * Limitation: surcharge and cess are not split separately in the deductee rows
 * (statutory.tds already includes both). HR should verify breakdown with CA.
 */

const fmtDt = (d)    => {
    if (!d) return '';
    const dt = new Date(d);
    const dd = String(dt.getUTCDate()).padStart(2, '0');
    const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const yy = dt.getUTCFullYear();
    return `${dd}/${mm}/${yy}`;
};
const pipe = (fields) => fields.join('|') + '|';

/**
 * @param {Object} org         – Organization doc (name, TAN, PAN, address, phone, email)
 * @param {string} fy          – "2025-26"
 * @param {string} quarter     – "Q1" | "Q2" | "Q3" | "Q4"
 * @param {Array}  challans    – TDSChallan documents for the quarter (sorted by date)
 * @param {Array}  deductees   – Array of { employee, months } where months = SalaryCalculation rows
 *                               Each employee: { _id, empCode, firstname, lastname, panNumber, email }
 *                               Each month: { month, year, grossSalary, statutory: { tds, surcharge } }
 * @returns {string} pipe-delimited text file content
 */
export function buildForm24QText(org, fy, quarter, challans, deductees) {
    const startYear = parseInt(fy.split('-')[0], 10);
    const lines     = [];

    // ── Batch Header ──────────────────────────────────────────────────────────
    const bh = pipe([
        'BH',
        '01',                        // Batch No
        String(startYear),           // Financial Year (start year)
        quarter,                     // Q1/Q2/Q3/Q4
        org.name || '',              // Name of Deductor
        org.TAN  || '',              // TAN
        org.PAN  || '',              // PAN
        'A',                         // Type of Deductor: A = Company, C = Others
        org.address?.addressLine1 || org.name || '', // Address Line 1
        org.address?.addressLine2 || '',             // Address Line 2
        org.address?.city         || '',             // Address Line 3
        org.address?.state        || '',             // Address Line 4
        org.address?.pinCode      || '',             // Address Line 5
        '',                          // STD Code
        org.contactNumber || '',     // Phone No
        org.email || '',             // Email
        '',                          // Email 2
        org.name || '',              // Responsible Person Name
        'Director',                  // Responsible Person Designation
        org.PAN  || '',              // Responsible Person PAN
        '',                          // Resp STD Code
        org.contactNumber || '',     // Resp Phone
        '',                          // Resp Mobile
        org.email || '',             // Resp Email
        '',                          // CA Name
        '',                          // CA TAN Reg No
        '',                          // CA Membership No
        '',                          // CIT Circle
    ]);
    lines.push(bh);

    // ── Challans + Deductees ──────────────────────────────────────────────────
    // For v1: if multiple challans exist, the last one gets all deductees.
    // HR should adjust this mapping in NSDL RPU for precise multi-challan filing.
    const totalDeductees = deductees.reduce((s, emp) => s + (emp.months?.length || 0), 0);

    challans.forEach((challan, ci) => {
        const isLastChallan = ci === challans.length - 1;
        const numDeductees  = isLastChallan ? totalDeductees : 0;

        const cd = pipe([
            'CD',
            challan.bsrCode,                       // BSR Code (7 digits)
            fmtDt(challan.challanDate),             // Date of Deposit (DD/MM/YYYY)
            challan.challanSerialNo,                // Challan Serial No
            String(Math.round(challan.depositAmount)), // TDS Deposited
            challan.sectionCode || '92A',           // Section Code
            challan.section || '192A',              // Nature of Payment
            '',                                    // Last Transfer Voucher No (blank for e-pay)
            '',                                    // DDO Serial No
            '',                                    // DDO TAN
            String(numDeductees),                  // Number of Deductees
        ]);
        lines.push(cd);

        // Only add DD records under the last challan (v1 simplification)
        if (!isLastChallan) return;

        let ddSerial = 1;
        for (const emp of deductees) {
            const name = `${emp.employee.firstname || ''} ${emp.employee.lastname || ''}`.trim();
            const pan  = (emp.employee.panNumber || 'PANNOTAVBL').toUpperCase().trim();

            for (const m of (emp.months || [])) {
                const tds       = Math.round(m.statutory?.tds || 0);
                const surcharge = Math.round(m.statutory?.surcharge || 0);
                const cess      = 0; // not stored separately in SalaryCalculation; statutory.tds already includes cess
                const totalTax  = tds;

                // Payment date = last day of the month (salary payment date)
                const payDate = new Date(Date.UTC(m.year, m.month - 1 + 1, 0)); // last day of month

                const rate = (m.grossSalary > 0 && tds > 0)
                    ? ((tds / m.grossSalary) * 100).toFixed(2)
                    : '0.00';

                const dd = pipe([
                    'DD',
                    String(ddSerial++),             // Serial No
                    pan,                            // PAN of Deductee
                    name,                           // Name of Deductee
                    fmtDt(payDate),                 // Date of Payment
                    String(Math.round(m.grossSalary || 0)), // Amount Paid/Credited
                    String(tds),                    // TDS Deducted
                    String(surcharge),              // Surcharge
                    String(cess),                   // Education Cess
                    String(totalTax),               // Total Tax Deposited
                    rate,                           // Rate (%)
                    '',                             // Reason for non-deduction
                    'N',                            // Higher rate applicable
                ]);
                lines.push(dd);
            }
        }
    });

    return lines.join('\r\n');
}

/**
 * Compose the filename for the export:
 * 24Q_<TAN>_<FY>_<Q>.txt
 */
export function form24QFileName(org, fy, quarter) {
    const tan = (org.TAN || 'NOTAVBL').replace(/[^A-Z0-9]/gi, '').toUpperCase();
    return `24Q_${tan}_${fy.replace('-', '_')}_${quarter}.txt`;
}
