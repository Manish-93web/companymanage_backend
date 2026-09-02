import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { Employee } from "../models/Employee.model.js";
import { Organization } from "../models/Organization.model.js";
import { resolveListOrgIds } from "../utils/orgScopeGuard.js";
import { formatGenericCSV, formatICICI, formatHDFC, formatSBI } from "../utils/bankFileFormatters.js";

const FORMATTERS = {
    generic: formatGenericCSV,
    icici: formatICICI,
    hdfc: formatHDFC,
    sbi: formatSBI,
};

export const HandlePreviewBankFile = async (req, res) => {
    try {
        const { month, year, organizationID, format = 'generic' } = req.body;

        if (!month || !year) {
            return res.status(400).json({ success: false, message: "month and year are required" });
        }

        // A caller-supplied organizationID used to be trusted outright and walked for
        // descendants with NO check it was in the caller's own tree/grant — any HR could
        // export another tenant's bank account numbers, IFSC codes, and net salaries.
        // resolveListOrgIds narrows by the requested org, never widens past the caller's
        // actual scope (Admin: requested org's tree, or unrestricted if none given).
        const orgIds = await resolveListOrgIds(req, organizationID);

        const query = { month: parseInt(month), year: parseInt(year), isLocked: true };
        if (orgIds) query.organizationID = { $in: orgIds };

        const calculations = await SalaryCalculation.find(query)
            .populate('employee', 'firstname lastname empCode bankAccountNumber bankName ifscCode bankBranch')
            .lean();

        const records = [];
        const warnings = [];

        for (const calc of calculations) {
            const emp = calc.employee;
            if (!emp) continue;

            const name = `${emp.firstname || ''} ${emp.lastname || ''}`.trim();

            if (!emp.bankAccountNumber || !emp.ifscCode) {
                warnings.push({ empCode: emp.empCode, name, reason: 'Missing bank account or IFSC' });
                continue;
            }

            records.push({
                empCode: emp.empCode || '',
                name,
                bankName: emp.bankName || '',
                accountNumber: emp.bankAccountNumber || '',
                ifscCode: emp.ifscCode || '',
                bankBranch: emp.bankBranch || '',
                netSalary: Math.round((calc.finalPayableSalary || 0) * 100) / 100,
            });
        }

        const totalAmount = records.reduce((sum, r) => sum + r.netSalary, 0);

        return res.status(200).json({
            success: true,
            data: {
                records,
                warnings,
                summary: {
                    totalEmployees: records.length,
                    skipped: warnings.length,
                    totalAmount: Math.round(totalAmount * 100) / 100,
                    format,
                    month: parseInt(month),
                    year: parseInt(year),
                }
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const HandleGenerateBankFile = async (req, res) => {
    try {
        const { month, year, organizationID, format = 'generic' } = req.body;

        if (!month || !year) {
            return res.status(400).json({ success: false, message: "month and year are required" });
        }

        const formatter = FORMATTERS[format];
        if (!formatter) {
            return res.status(400).json({ success: false, message: `Invalid format: ${format}. Use: ${Object.keys(FORMATTERS).join(', ')}` });
        }

        // A caller-supplied organizationID used to be trusted outright and walked for
        // descendants with NO check it was in the caller's own tree/grant — any HR could
        // export another tenant's bank account numbers, IFSC codes, and net salaries.
        // resolveListOrgIds narrows by the requested org, never widens past the caller's
        // actual scope (Admin: requested org's tree, or unrestricted if none given).
        const orgIds = await resolveListOrgIds(req, organizationID);

        const query = { month: parseInt(month), year: parseInt(year), isLocked: true };
        if (orgIds) query.organizationID = { $in: orgIds };

        const calculations = await SalaryCalculation.find(query)
            .populate('employee', 'firstname lastname empCode bankAccountNumber bankName ifscCode bankBranch')
            .lean();

        // Get org name for file header
        const org = organizationID ? await Organization.findById(organizationID).select('name').lean() : null;
        const orgName = org?.name || 'Organization';

        const records = [];
        for (const calc of calculations) {
            const emp = calc.employee;
            if (!emp || !emp.bankAccountNumber || !emp.ifscCode) continue;

            records.push({
                empCode: emp.empCode || '',
                name: `${emp.firstname || ''} ${emp.lastname || ''}`.trim(),
                bankName: emp.bankName || '',
                accountNumber: emp.bankAccountNumber || '',
                ifscCode: emp.ifscCode || '',
                bankBranch: emp.bankBranch || '',
                netSalary: Math.round((calc.finalPayableSalary || 0) * 100) / 100,
            });
        }

        if (records.length === 0) {
            return res.status(404).json({ success: false, message: "No eligible records found. Ensure salaries are locked and employees have bank details." });
        }

        const fileContent = formatter(records, orgName, parseInt(month), parseInt(year));
        const MONTH_NAMES = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        const filename = `Salary_${format.toUpperCase()}_${MONTH_NAMES[parseInt(month)-1]}_${year}.csv`;

        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        return res.send(fileContent);
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};
