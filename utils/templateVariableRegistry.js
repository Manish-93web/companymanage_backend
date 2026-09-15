/**
 * templateVariableRegistry.js
 *
 * Master catalogue of every variable the VariableResolver can produce.
 * This is the single source of truth consumed by:
 *  - VariableSelectorPanel (frontend) — to show the browse list
 *  - VariableResolver (backend)       — as documentation / validation reference
 *
 * Structure:
 *   { group, label, key, description, example, type }
 *
 * 'key' is exactly the Handlebars placeholder: {{key}}
 */

export const TEMPLATE_VARIABLE_REGISTRY = [
    // ─── Employee ─────────────────────────────────────────────────────────────
    {
        group: 'Employee',
        label: 'Full Name',
        key: 'employee_name',
        description: 'First name + last name of the employee',
        example: 'Ravi Kumar',
        type: 'string',
    },
    {
        group: 'Employee',
        label: 'First Name',
        key: 'employee_firstname',
        description: 'First name only',
        example: 'Ravi',
        type: 'string',
    },
    {
        group: 'Employee',
        label: 'Last Name',
        key: 'employee_lastname',
        description: 'Last name only',
        example: 'Kumar',
        type: 'string',
    },
    {
        group: 'Employee',
        label: 'Employee Code',
        key: 'employee_code',
        description: 'Unique employee identifier code',
        example: 'AKS-ENG-001',
        type: 'string',
    },
    {
        group: 'Employee',
        label: 'Email',
        key: 'employee_email',
        description: 'Official work email address',
        example: 'ravi.kumar@company.com',
        type: 'string',
    },
    {
        group: 'Employee',
        label: 'Contact Number',
        key: 'employee_contact',
        description: 'Employee phone number',
        example: '+91 9876543210',
        type: 'string',
    },
    {
        group: 'Employee',
        label: 'Designation',
        key: 'designation',
        description: 'Job title / designation',
        example: 'Software Engineer',
        type: 'string',
    },
    {
        group: 'Employee',
        label: 'Department',
        key: 'department',
        description: 'Department name',
        example: 'Engineering',
        type: 'string',
    },
    {
        group: 'Employee',
        label: 'Joining Date',
        key: 'joining_date',
        description: 'Date the employee joined the organisation',
        example: '01 April 2024',
        type: 'date',
    },
    {
        group: 'Employee',
        label: 'Gender',
        key: 'gender',
        description: 'Gender of the employee',
        example: 'Male',
        type: 'string',
    },
    {
        group: 'Employee',
        label: 'PAN Number',
        key: 'pan_number',
        description: 'PAN card number',
        example: 'ABCDE1234F',
        type: 'string',
    },
    {
        group: 'Employee',
        label: 'UAN Number',
        key: 'uan_number',
        description: 'Universal Account Number for PF',
        example: '100123456789',
        type: 'string',
    },
    {
        group: 'Employee',
        label: 'EPF Number',
        key: 'epf_number',
        description: 'Employee Provident Fund member number',
        example: 'KA/BNG/00123/000/001',
        type: 'string',
    },
    {
        group: 'Employee',
        label: 'ESI Number',
        key: 'esi_number',
        description: 'Employee State Insurance number',
        example: '1234567890',
        type: 'string',
    },
    {
        group: 'Employee',
        label: 'Bank Account Number',
        key: 'bank_account_number',
        description: 'Bank account number',
        example: '12345678901',
        type: 'string',
    },
    {
        group: 'Employee',
        label: 'Bank Name',
        key: 'bank_name',
        description: 'Name of the bank',
        example: 'HDFC Bank',
        type: 'string',
    },

    // ─── Payroll / Salary ─────────────────────────────────────────────────────
    {
        group: 'Payroll',
        label: 'Basic Pay',
        key: 'basic_pay',
        description: 'Basic pay amount (formatted)',
        example: '₹50,000.00',
        type: 'currency',
    },
    {
        group: 'Payroll',
        label: 'Gross Salary',
        key: 'gross_salary',
        description: 'Total gross earnings before deductions',
        example: '₹65,000.00',
        type: 'currency',
    },
    {
        group: 'Payroll',
        label: 'Total Deductions',
        key: 'total_deductions',
        description: 'Total of all deductions',
        example: '₹6,800.00',
        type: 'currency',
    },
    {
        group: 'Payroll',
        label: 'Net Salary',
        key: 'net_salary',
        description: 'Take-home pay after deductions',
        example: '₹58,200.00',
        type: 'currency',
    },
    {
        group: 'Payroll',
        label: 'Net Salary in Words',
        key: 'net_salary_words',
        description: 'Net salary amount expressed in words',
        example: 'Fifty Eight Thousand Two Hundred Rupees Only',
        type: 'string',
    },
    {
        group: 'Payroll',
        label: 'CTC (Annual)',
        key: 'ctc',
        description: 'Annual Cost to Company',
        example: '₹7,80,000',
        type: 'currency',
    },
    {
        group: 'Payroll',
        label: 'Pay Month',
        key: 'pay_month',
        description: 'Month for which salary is being paid',
        example: 'March',
        type: 'string',
    },
    {
        group: 'Payroll',
        label: 'Pay Year',
        key: 'pay_year',
        description: 'Year for which salary is being paid',
        example: '2026',
        type: 'string',
    },
    {
        group: 'Payroll',
        label: 'Working Days',
        key: 'total_working_days',
        description: 'Total working days in the month',
        example: '26',
        type: 'number',
    },
    {
        group: 'Payroll',
        label: 'Present Days',
        key: 'present_days',
        description: 'Days actually worked by the employee',
        example: '24',
        type: 'number',
    },
    {
        group: 'Payroll',
        label: 'Days in Month',
        key: 'days_in_month',
        description: 'Total calendar days in the pay month',
        example: '31',
        type: 'number',
    },
    {
        group: 'Payroll',
        label: 'Earnings (loop)',
        key: 'earnings',
        description: 'Array of earning components. Use {{#each earnings}}{{this.label}} {{this.amount}}{{/each}}',
        example: '[{label:"Basic",amount:"₹50,000"},{label:"HRA",amount:"₹15,000"}]',
        type: 'array',
    },
    {
        group: 'Payroll',
        label: 'Deductions (loop)',
        key: 'deductions',
        description: 'Array of deduction components. Use {{#each deductions}}{{this.label}} {{this.amount}}{{/each}}',
        example: '[{label:"PF",amount:"₹1,800"},{label:"PT",amount:"₹200"}]',
        type: 'array',
    },

    // ─── Organisation ─────────────────────────────────────────────────────────
    {
        group: 'Organisation',
        label: 'Company Name',
        key: 'company_name',
        description: 'Name of the employing organisation',
        example: 'Digital BrandAI Pvt Ltd',
        type: 'string',
    },
    {
        group: 'Organisation',
        label: 'Company Address',
        key: 'company_address',
        description: 'Registered address of the organisation',
        example: '123 Tech Park, Bangalore, KA 560001',
        type: 'string',
    },
    {
        group: 'Organisation',
        label: 'Company Email',
        key: 'company_email',
        description: 'Official organisation email',
        example: 'hr@digitalbrandai.com',
        type: 'string',
    },
    {
        group: 'Organisation',
        label: 'GST Number',
        key: 'gst_number',
        description: 'GST registration number of the company',
        example: '29ABCDE1234F1Z5',
        type: 'string',
    },

    // ─── HR / Signatory ───────────────────────────────────────────────────────
    {
        group: 'HR',
        label: 'HR Name',
        key: 'hr_name',
        description: 'Full name of the HR who generated the document',
        example: 'Priya Sharma',
        type: 'string',
    },
    {
        group: 'HR',
        label: 'HR Email',
        key: 'hr_email',
        description: 'Email of the HR who generated the document',
        example: 'priya.sharma@digitalbrandai.com',
        type: 'string',
    },

    // ─── Document / Computed ──────────────────────────────────────────────────
    {
        group: 'Document',
        label: 'Effective Date',
        key: 'effective_date',
        description: 'Effective date of the document (e.g. increment effective from)',
        example: '01 April 2026',
        type: 'date',
    },
    {
        group: 'Document',
        label: 'Letter Date',
        key: 'letter_date',
        description: 'Date on which this letter / document is issued',
        example: '04 April 2026',
        type: 'date',
    },
    {
        group: 'Document',
        label: 'Last Working Day',
        key: 'last_working_day',
        description: 'Confirmed last day (populated from resignation)',
        example: '30 April 2026',
        type: 'date',
    },
    {
        group: 'Document',
        label: 'Relief Date',
        key: 'relief_date',
        description: 'Date on which employee was officially relieved',
        example: '30 April 2026',
        type: 'date',
    },
    {
        group: 'Document',
        label: 'Experience (Years)',
        key: 'experience_years',
        description: 'Total years of service at the company',
        example: '2 years 3 months',
        type: 'string',
    },
];

/**
 * Returns a flat array of all variable keys — used for validation.
 */
export const getAllVariableKeys = () => TEMPLATE_VARIABLE_REGISTRY.map(v => v.key);

/**
 * Returns the registry grouped by group name — used by VariableSelectorPanel.
 * @returns {Object} { 'Employee': [...], 'Payroll': [...], ... }
 */
export const getRegistryByGroup = () => {
    return TEMPLATE_VARIABLE_REGISTRY.reduce((acc, variable) => {
        if (!acc[variable.group]) acc[variable.group] = [];
        acc[variable.group].push(variable);
        return acc;
    }, {});
};
