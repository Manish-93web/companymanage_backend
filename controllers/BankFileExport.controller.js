import AdmZip from "adm-zip";
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { Organization } from "../models/Organization.model.js";
import { BankExportConfig } from "../models/BankExportConfig.model.js";
import { resolveListOrgIds } from "../utils/orgScopeGuard.js";
import { logAction } from "../utils/logger.js";
import {
    FORMATTERS_BY_BANK_KEY,
    detectBankKey,
    groupRecordsByBank,
} from "../utils/bankFileFormatters.js";

const MONTH_NAMES = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const EMPLOYEE_SELECT = 'firstname lastname empCode email bankAccountNumber bankName ifscCode bankBranch';

// Builds the flat record list + warnings from a set of SalaryCalculation docs, tagging
// each record with whether it came from a locked (final) or unlocked (draft) period and
// which org actually pays it (calc.organizationID — the BILLING org; for a deputed
// employee this differs from Employee.organizationID, the permanent home org).
//
// A deputed employee's calc used to sometimes get duplicated — a stale doc left under the
// home org alongside the real one under the billing org (see scripts/cleanupDuplicateSalaryCalcs.js).
// That cleanup is a manual/dry-run tool, not guaranteed to have run on every org — a query
// spanning both orgs (e.g. a Group-level export) could still pull in both docs for the same
// person. Since this feature pays real money, collapse to ONE record per employee here rather
// than trust the upstream data is clean: prefer the locked doc (final figure) over an
// unlocked one, then the most recently updated.
function buildRecords(calculations) {
    const byEmployee = new Map();
    const warnings = [];

    for (const calc of calculations) {
        const emp = calc.employee;
        if (!emp) continue;

        const name = `${emp.firstname || ''} ${emp.lastname || ''}`.trim();

        if (!emp.bankAccountNumber || !emp.ifscCode) {
            warnings.push({ empCode: emp.empCode, name, reason: 'Missing bank account or IFSC' });
            continue;
        }

        const key = String(emp._id);
        const existing = byEmployee.get(key);
        if (existing) {
            const existingWins = existing.locked === !!calc.isLocked
                ? existing.calcUpdatedAt >= new Date(calc.updatedAt || 0).getTime()
                : existing.locked;
            if (existingWins) continue;
            warnings.push({ empCode: emp.empCode, name, reason: 'Duplicate payroll record for this period — kept the newer/locked one' });
        }

        byEmployee.set(key, {
            empCode: emp.empCode || '',
            employeeId: emp._id,
            organizationID: calc.organizationID,
            name,
            email: emp.email || '',
            bankName: emp.bankName || '',
            accountNumber: emp.bankAccountNumber || '',
            ifscCode: emp.ifscCode || '',
            bankBranch: emp.bankBranch || '',
            netSalary: Math.round((calc.finalPayableSalary || 0) * 100) / 100,
            locked: !!calc.isLocked,
            calcUpdatedAt: new Date(calc.updatedAt || 0).getTime(),
        });
    }

    const records = [...byEmployee.values()].map(({ calcUpdatedAt, ...r }) => r);
    return { records, warnings };
}

// A bank file is a payment instruction FROM one legal entity's bank account. If the
// resolved records span more than one billing org (an Admin picked "All Organizations", or
// a Group org whose descendants each run independent payroll), a single merged file would
// silently mix employees who need to be debited from different company accounts.
function distinctOrgIds(records) {
    return [...new Set(records.map(r => String(r.organizationID)))];
}

export const HandlePreviewBankFile = async (req, res) => {
    try {
        const { month, year, organizationID, format = 'generic', splitByBank = false } = req.body;

        if (!month || !year) {
            return res.status(400).json({ success: false, message: "month and year are required" });
        }

        // A caller-supplied organizationID used to be trusted outright and walked for
        // descendants with NO check it was in the caller's own tree/grant — any HR could
        // export another tenant's bank account numbers, IFSC codes, and net salaries.
        // resolveListOrgIds narrows by the requested org, never widens past the caller's
        // actual scope (Admin: requested org's tree, or unrestricted if none given).
        const orgIds = await resolveListOrgIds(req, organizationID);

        const query = { month: parseInt(month), year: parseInt(year) };
        if (orgIds) query.organizationID = { $in: orgIds };

        // Locked AND unlocked are both fetched — unlocked rows are surfaced to the
        // caller (tagged, counted, warned-about in the UI) rather than silently
        // vanishing, which used to be indistinguishable from "no employees at all".
        const calculations = await SalaryCalculation.find(query)
            .populate('employee', EMPLOYEE_SELECT)
            .lean();

        const { records, warnings } = buildRecords(calculations);
        const unlockedCount = records.filter(r => !r.locked).length;

        const totalAmount = records.reduce((sum, r) => sum + r.netSalary, 0);

        let reasonForEmpty;
        if (records.length === 0) {
            reasonForEmpty = calculations.length === 0
                ? `Payroll for ${MONTH_NAMES[parseInt(month) - 1]} ${year} hasn't been run for this organization yet.`
                : `Payroll exists for this period, but every employee is missing a bank account number or IFSC code.`;
        }

        let bankGroups;
        if (splitByBank) {
            const counts = new Map();
            for (const r of records) {
                const key = detectBankKey(r.bankName);
                counts.set(key, (counts.get(key) || 0) + 1);
            }
            bankGroups = [...counts.entries()].map(([bank, count]) => ({ bank, count }));
        }

        // A bank file can only ever be debited from ONE company's account — surfaced here
        // (before Download is even clicked) so the UI can block the download and explain why,
        // rather than the user hitting a 400 after picking "All Organizations" or a Group org.
        const orgIdsInResult = distinctOrgIds(records);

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
                    unlockedCount,
                    reasonForEmpty,
                    bankGroups,
                    distinctOrgCount: orgIdsInResult.length,
                }
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const HandleGenerateBankFile = async (req, res) => {
    try {
        const {
            month, year, organizationID, format = 'generic',
            excludedEmployeeIds = [], includeUnlocked = false, splitByBank = false,
        } = req.body;

        if (!month || !year) {
            return res.status(400).json({ success: false, message: "month and year are required" });
        }

        if (!splitByBank && !FORMATTERS_BY_BANK_KEY[format]) {
            return res.status(400).json({ success: false, message: `Invalid format: ${format}. Use: ${Object.keys(FORMATTERS_BY_BANK_KEY).join(', ')}` });
        }

        // A caller-supplied organizationID used to be trusted outright and walked for
        // descendants with NO check it was in the caller's own tree/grant — any HR could
        // export another tenant's bank account numbers, IFSC codes, and net salaries.
        // resolveListOrgIds narrows by the requested org, never widens past the caller's
        // actual scope (Admin: requested org's tree, or unrestricted if none given).
        const orgIds = await resolveListOrgIds(req, organizationID);

        const query = { month: parseInt(month), year: parseInt(year) };
        if (orgIds) query.organizationID = { $in: orgIds };
        if (!includeUnlocked) query.isLocked = true;

        const calculations = await SalaryCalculation.find(query).populate('employee', EMPLOYEE_SELECT).lean();
        const { records: allRecords } = buildRecords(calculations);

        // excludedEmployeeIds only ever REMOVES from the caller's own query result — it
        // can't be used to smuggle in a record the query wouldn't otherwise have returned.
        const excludedSet = new Set((excludedEmployeeIds || []).map(String));
        const records = allRecords.filter(r => !excludedSet.has(String(r.employeeId)));

        if (records.length === 0) {
            return res.status(404).json({ success: false, message: "No eligible records found. Ensure employees have bank details, and payroll is locked (or 'include unlocked' is on)." });
        }

        // A bank file is a payment instruction FROM one legal entity's bank account — never
        // merge employees billed to different orgs into one file (see distinctOrgIds' comment).
        // This can happen even for a single specific org picked in the UI, when that org has
        // descendants that run their own independent payroll — so it's checked against the
        // ACTUAL billing orgs in the result, not against whether "All Organizations" was picked.
        const payingOrgIds = distinctOrgIds(records);
        if (payingOrgIds.length > 1) {
            return res.status(400).json({
                success: false,
                message: `This selection spans ${payingOrgIds.length} different paying organizations — a bank file can only be debited from one company's account. Narrow the Organization filter to a single company before downloading.`,
            });
        }
        // The employer's OWN bank config/name for the file — derived from the org that
        // ACTUALLY pays these records (payingOrgIds[0]), not the raw request param, since a
        // caller may have picked a parent Group org whose real billing org is a child.
        const payingOrgId = payingOrgIds[0];
        const [org, bankConfig] = await Promise.all([
            Organization.findById(payingOrgId).select('name').lean(),
            BankExportConfig.findOne({ organizationID: payingOrgId }).lean(),
        ]);
        const orgName = org?.name || 'Organization';

        const excludedCount = allRecords.length - records.length;
        const unlockedCount = records.filter(r => !r.locked).length;
        const logDescription = splitByBank
            ? `Bank-split export — ${MONTH_NAMES[parseInt(month) - 1]} ${year} — ${records.length} employees, ${excludedCount} excluded, ${unlockedCount} from unlocked payroll`
            : `${format.toUpperCase()} export — ${MONTH_NAMES[parseInt(month) - 1]} ${year} — ${records.length} employees, ${excludedCount} excluded, ${unlockedCount} from unlocked payroll`;
        logAction(req, "EXPORT", "Salary", payingOrgId, "BankFileExport", null, null, logDescription);

        if (splitByBank) {
            const files = groupRecordsByBank(records, orgName, parseInt(month), parseInt(year), bankConfig || {});
            const zip = new AdmZip();
            for (const f of files) zip.addFile(f.filename, Buffer.from(f.content, 'utf-8'));
            const zipFilename = `Salary_BankSplit_${MONTH_NAMES[parseInt(month) - 1]}_${year}.zip`;

            res.setHeader('Content-Type', 'application/zip');
            res.setHeader('Content-Disposition', `attachment; filename="${zipFilename}"`);
            return res.send(zip.toBuffer());
        }

        const formatter = FORMATTERS_BY_BANK_KEY[format];
        const fileContent = formatter(records, orgName, parseInt(month), parseInt(year), bankConfig || {});
        const filename = `Salary_${format.toUpperCase()}_${MONTH_NAMES[parseInt(month) - 1]}_${year}.csv`;

        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        return res.send(fileContent);
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};
