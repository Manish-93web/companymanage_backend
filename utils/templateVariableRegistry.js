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
        example: 'DigitalBrandAI Technologies Pvt Ltd',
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
export const getRegistryByGroup = (variables = TEMPLATE_VARIABLE_REGISTRY) => {
    return variables.reduce((acc, variable) => {
        if (!acc[variable.group]) acc[variable.group] = [];
        acc[variable.group].push(variable);
        return acc;
    }, {});
};

// Prompt field types that resolve to a single printable placeholder. `salaryComponents`
// renders a whole table (via the salaryAnnexure block, not a `{{key}}`), so it has no
// standalone merge field to offer here — same reason the resolver itself only exposes it
// through `ctc_rows`/`ctc_*` keys, never as `{{revised_structure}}`.
const PROMPT_FIELD_TYPE_MAP = { currency: 'currency', date: 'date', text: 'string', number: 'number' };

// Mirrors VariableResolver.service.js's own INCREMENT_REVISED_KEY gate: a letter type only
// gets the increment_* comparison fields once it declares `revised_structure`, because
// that's the one field that actually makes the increment context resolve.
const INCREMENT_REVISED_KEY = 'revised_structure';
const INCREMENT_VARIABLES = [
    { group: 'Increment', label: 'Previous Annual CTC', key: 'increment_old_ctc_annual', description: 'Annual CTC before this revision', example: '₹18,00,000', type: 'currency' },
    { group: 'Increment', label: 'Revised Annual CTC', key: 'increment_new_ctc_annual', description: 'Annual CTC after this revision', example: '₹21,60,000', type: 'currency' },
    { group: 'Increment', label: 'Previous Monthly Gross', key: 'increment_old_gross_monthly', description: 'Monthly gross salary before this revision', example: '₹1,48,200', type: 'currency' },
    { group: 'Increment', label: 'Revised Monthly Gross', key: 'increment_new_gross_monthly', description: 'Monthly gross salary after this revision', example: '₹1,78,200', type: 'currency' },
    { group: 'Increment', label: 'Increment %', key: 'increment_percent', description: 'Percentage increase, computed on annual CTC', example: '13%', type: 'string' },
    { group: 'Increment', label: 'Total Annual Compensation (incl. bonus)', key: 'ctc_total_with_bonus_annual', description: 'Revised annual CTC plus this round\'s bonus, if any', example: '₹22,20,000', type: 'currency' },
];

/**
 * The registry for ONE letter type — the static catalogue above, plus that type's own
 * prompt fields (so a bespoke field like a client's "Bonus" or "Arrears from" shows up in
 * the picker the moment someone adds it on the Letter Types screen, no code change needed)
 * and, for increment-style letters, the computed comparison fields.
 *
 * This is what makes the merge-field picker usable by a non-technical HR admin: the static
 * list alone only covers fields every letter type shares, never the ones specific to a
 * client's own letter.
 */
export const getRegistryForLetterType = (letterType) => {
    const promptFields = letterType?.promptFields || [];
    const staticKeys = new Set(getAllVariableKeys());
    const extra = [];

    for (const field of promptFields) {
        const mapped = PROMPT_FIELD_TYPE_MAP[field?.type];
        // Already in the static list (e.g. every letter type's own `effective_date`) —
        // skip the duplicate rather than showing the same field under two groups.
        if (!mapped || !field.key || staticKeys.has(field.key)) continue;
        extra.push({
            group: 'This Letter’s Fields',
            label: field.label || field.key,
            key: field.key,
            description: field.helpText || `Answered at issue time (${field.type})`,
            example: '',
            type: mapped,
        });
        // The amount-in-words companion the resolver actually produces for every currency
        // field — genuinely printable in body text, unlike the `_raw` number used only
        // inside {{#if}} guards, which isn't offered here to keep the list non-technical.
        if (field.type === 'currency') {
            extra.push({
                group: 'This Letter’s Fields',
                label: `${field.label || field.key} (in words)`,
                key: `${field.key}_words`,
                description: `${field.label || field.key}, spelled out`,
                example: 'Sixty Thousand Rupees Only',
                type: 'string',
            });
        }
    }

    if (promptFields.some(f => f?.key === INCREMENT_REVISED_KEY)) {
        extra.push(...INCREMENT_VARIABLES);
    }

    const variables = [...TEMPLATE_VARIABLE_REGISTRY, ...extra];
    return { flat: variables, grouped: getRegistryByGroup(variables) };
};
