import numberToWords from 'number-to-words';
const { toWords } = numberToWords;

/**
 * Generate HTML template for salary slip
 * @param {Object} data - Salary slip data
 * @returns {String} HTML string
 */
export const generateSalarySlipHTML = (data) => {
    const {
        employeeName,
        employeeID,
        designation,
        joiningDate,
        month,
        year,
        totalDaysInMonth,
        presentDays,
        earnings,
        deductions,
        grossSalary,
        totalDeduction,
        netSalary,
        organizationName,
        organizationAddress
    } = data;

    // Convert month number to name
    const monthNames = ['January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'];
    const monthName = monthNames[month - 1];

    // Convert net salary to words with error handling
    let capitalizedWords = 'Amount Not Available';
    try {
        const netSalaryInWords = toWords(Math.round(netSalary));
        capitalizedWords = netSalaryInWords
            .split(' ')
            .map(word => word.charAt(0).toUpperCase() + word.slice(1))
            .join(' ');
    } catch (error) {
        // console.error('Error converting salary to words:', error);
        capitalizedWords = `Rupees ${Math.round(netSalary)}`;
    }

    // Format date
    const formatDate = (dateStr) => {
        if (!dateStr) return 'N/A';
        const date = new Date(dateStr);
        const day = String(date.getDate()).padStart(2, '0');
        const mon = String(date.getMonth() + 1).padStart(2, '0');
        const yr = date.getFullYear();
        return `${day}-${monthNames[date.getMonth()].substring(0, 3)}-${yr}`;
    };

    // Generate earnings rows
    const earningsRows = earnings.map(item => `
        <tr>
            <td style="padding: 8px; border: 1px solid #000;">${item.name}</td>
            <td style="padding: 8px; border: 1px solid #000; text-align: right;">${item.amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
        </tr>
    `).join('');

    // Generate deductions rows
    const deductionsRows = deductions.map(item => `
        <tr>
            <td style="padding: 8px; border: 1px solid #000;">${item.name}</td>
            <td style="padding: 8px; border: 1px solid #000; text-align: right;">${item.amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
        </tr>
    `).join('');

    return `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Salary Slip - ${monthName} ${year}</title>
    <style>
        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }
        
        body {
            font-family: Arial, sans-serif;
            padding: 20px;
            background: white;
        }
        
        .container {
            max-width: 900px;
            margin: 0 auto;
            border: 2px solid #000;
            padding: 0;
        }
        
        .header {
            text-align: center;
            padding: 15px;
            border-bottom: 2px solid #000;
        }
        
        .header h1 {
            font-size: 20px;
            font-weight: bold;
            margin-bottom: 5px;
            text-transform: uppercase;
        }
        
        .header h2 {
            font-size: 14px;
            font-weight: normal;
        }
        
        .content {
            padding: 20px;
        }
        
        table {
            width: 100%;
            border-collapse: collapse;
            margin-bottom: 15px;
        }
        
        th, td {
            padding: 8px;
            text-align: left;
            border: 1px solid #000;
        }
        
        th {
            background-color: #f0f0f0;
            font-weight: bold;
        }
        
        .info-table {
            margin-bottom: 20px;
        }
        
        .info-table td {
            padding: 6px 8px;
        }
        
        .salary-table {
            margin-top: 20px;
        }
        
        .salary-table th {
            background-color: #e0e0e0;
            text-align: center;
        }
        
        .total-row {
            font-weight: bold;
            background-color: #f5f5f5;
        }
        
        .net-salary {
            margin-top: 20px;
            padding: 10px;
            border: 2px solid #000;
            text-align: right;
        }
        
        .net-salary-label {
            font-weight: bold;
            font-size: 14px;
        }
        
        .net-salary-amount {
            font-size: 18px;
            font-weight: bold;
            margin-top: 5px;
        }
        
        .amount-in-words {
            margin-top: 15px;
            padding: 10px;
            text-align: right;
            font-style: italic;
        }
        
        .signature-section {
            margin-top: 40px;
            text-align: right;
            padding-right: 30px;
        }
        
        .signature-line {
            margin-top: 60px;
            border-top: 1px solid #000;
            width: 200px;
            display: inline-block;
        }
        
        .signature-label {
            margin-top: 5px;
            font-weight: bold;
        }
        
        .two-column {
            display: flex;
            gap: 20px;
        }
        
        .column {
            flex: 1;
        }
        
        @media print {
            body {
                padding: 0;
            }
            .container {
                border: none;
            }
        }
    </style>
</head>
<body>
    <div class="container">
        <div class="header">
            <h1>${organizationName || ''}</h1>
            ${organizationAddress ? `<h2 style="font-size:12px;">${organizationAddress}</h2>` : ''}
            <h2>Pay Slip For The Month - ${monthName} ${year}</h2>
        </div>
        
        <div class="content">
            <!-- Employee Information -->
            <div class="two-column">
                <div class="column">
                    <table class="info-table">
                        <tr>
                            <td style="font-weight: bold; width: 150px;">Name of the Employee</td>
                            <td>${employeeName}</td>
                        </tr>
                        <tr>
                            <td style="font-weight: bold;">Employee ID</td>
                            <td>${employeeID}</td>
                        </tr>
                        <tr>
                            <td style="font-weight: bold;">Designation</td>
                            <td>${designation}</td>
                        </tr>
                        <tr>
                            <td style="font-weight: bold;">Joining Date</td>
                            <td>${formatDate(joiningDate)}</td>
                        </tr>
                    </table>
                </div>
                
                <div class="column">
                    <table class="info-table">
                        <tr>
                            <td style="font-weight: bold; width: 150px;">Total Day In Month</td>
                            <td style="text-align: right;">${totalDaysInMonth.toFixed(1)}</td>
                        </tr>
                        <tr>
                            <td style="font-weight: bold;">Present Days</td>
                            <td style="text-align: right;">${presentDays.toFixed(1)}</td>
                        </tr>
                    </table>
                </div>
            </div>
            
            <!-- Salary Details -->
            <table class="salary-table">
                <thead>
                    <tr>
                        <th style="width: 50%;">Particulars</th>
                        <th style="width: 25%;">Earnings</th>
                        <th style="width: 25%;">Deductions</th>
                    </tr>
                </thead>
                <tbody>
                    ${generateSalaryRows(earnings, deductions)}
                    <tr class="total-row">
                        <td style="padding: 8px; border: 1px solid #000; text-align: right;">Gross Salary Earned</td>
                        <td style="padding: 8px; border: 1px solid #000; text-align: right;">${grossSalary.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                        <td style="padding: 8px; border: 1px solid #000;"></td>
                    </tr>
                    <tr class="total-row">
                        <td style="padding: 8px; border: 1px solid #000; text-align: right;">Total Deduction</td>
                        <td style="padding: 8px; border: 1px solid #000;"></td>
                        <td style="padding: 8px; border: 1px solid #000; text-align: right;">${totalDeduction.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    </tr>
                </tbody>
            </table>
            
            <!-- Net Salary -->
            <div class="net-salary">
                <div class="net-salary-label">Net Salary</div>
                <div class="net-salary-amount">${netSalary.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
            </div>
            
            <div class="amount-in-words">
                ${capitalizedWords} Only
            </div>
            
            <!-- Signature -->
            <div class="signature-section">
                <div>For ${organizationName || ''}</div>
                <div class="signature-line"></div>
                <div class="signature-label">Director</div>
            </div>
        </div>
    </div>
</body>
</html>
    `;
};

/**
 * Helper function to generate salary rows with earnings and deductions side by side
 */
function generateSalaryRows(earnings, deductions) {
    const maxRows = Math.max(earnings.length, deductions.length);
    let rows = '';

    for (let i = 0; i < maxRows; i++) {
        const earning = earnings[i];
        const deduction = deductions[i];

        rows += '<tr>';

        // Particulars column (show earning or deduction name)
        if (earning) {
            rows += `<td style="padding: 8px; border: 1px solid #000;">${earning.name}</td>`;
        } else if (deduction) {
            rows += `<td style="padding: 8px; border: 1px solid #000;">${deduction.name}</td>`;
        } else {
            rows += `<td style="padding: 8px; border: 1px solid #000;"></td>`;
        }

        // Earnings column
        if (earning) {
            rows += `<td style="padding: 8px; border: 1px solid #000; text-align: right;">${earning.amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>`;
        } else {
            rows += `<td style="padding: 8px; border: 1px solid #000;"></td>`;
        }

        // Deductions column
        if (deduction) {
            rows += `<td style="padding: 8px; border: 1px solid #000; text-align: right;">${deduction.amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>`;
        } else {
            rows += `<td style="padding: 8px; border: 1px solid #000;"></td>`;
        }

        rows += '</tr>';
    }

    return rows;
}
