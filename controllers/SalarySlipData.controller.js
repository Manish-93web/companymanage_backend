import { SalaryCalculation } from '../models/SalaryCalculation.model.js';
import { Employee } from '../models/Employee.model.js';
import { Salary } from '../models/Salary.model.js';
import { StatutoryConfig } from '../models/StatutoryConfig.model.js';
import { resolveInheritedOrgString } from '../utils/hierarchy.js';
import { resolveScopedOrgIds } from '../utils/orgScopeGuard.js';
import { DEFAULT_SYSTEM_NOTE } from '../services/VariableResolver.service.js';
import { buildPayslipLines } from '../utils/payslipLines.js';
import { logAction } from '../utils/logger.js';
import { fillDeputedHostFields } from '../utils/deputationVisibility.js';

/**
 * Get salary slip data as JSON for frontend rendering
 * GET /api/v1/salary-calculation/salary-slip-data/:employeeId/:month/:year
 */
export const HandleGetSalarySlipData = async (req, res) => {
    try {
        const { month, year } = req.params;
        const { correctionMode } = req.query; // 'with' or 'without'
        const requestingUser = req.user;
        const employeeId = req.params.employeeId || requestingUser._id;

        // Validate parameters
        if (!month || !year) {
            return res.status(400).json({
                success: false,
                message: "Month and year are required"
            });
        }

        const monthNum = parseInt(month);
        const yearNum = parseInt(year);

        if (monthNum < 1 || monthNum > 12) {
            return res.status(400).json({
                success: false,
                message: "Month must be between 1 and 12"
            });
        }

        // Role-based access control
        if (requestingUser.role === 'Employee' && requestingUser._id.toString() !== employeeId) {
            return res.status(403).json({
                success: false,
                message: "You can only view your own salary slip"
            });
        }

        // Validate correction mode - only Admin and HR can use 'without' mode
        // Removed restriction for employees as per requirement
        /*
        if (correctionMode === 'without' && requestingUser.role === 'Employee') {
            return res.status(403).json({
                success: false,
                message: "Only Admin and HR can generate salary slips without corrections"
            });
        }
        */

        // Fetch salary calculation
        const salaryCalculation = await SalaryCalculation.findOne({
            employee: employeeId,
            month: monthNum,
            year: yearNum
        });

        if (!salaryCalculation) {
            return res.status(404).json({
                success: false,
                message: "Salary calculation not found for this month"
            });
        }

        // Fetch employee details
        const employee = await Employee.findById(employeeId)
            .populate('designation')
            .populate('department', 'name')
            .populate('organizationID');

        if (!employee) {
            return res.status(404).json({
                success: false,
                message: "Employee not found"
            });
        }
        await fillDeputedHostFields([employee]);

        // Fetch employee's salary configuration
        const employeeSalary = await Salary.findOne({ employee: employeeId })
            .populate({
                path: 'salarySets.set',
                model: 'SalarySet'
            });

        // Check organization access for HR users (allow descendant orgs)
        if (req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedOrgIds = [...(await resolveScopedOrgIds(req))];
            
            if (!allowedOrgIds.includes(employee.organizationID._id.toString())) {
                return res.status(403).json({
                    success: false,
                    message: "Access denied: You do not have permission to view this employee's salary slip."
                });
            }
        }

        // Prepare earnings and deductions.
        // Composed by utils/payslipLines.js — the SAME builder the Template Library path uses
        // (services/VariableResolver.service.js), so the built-in "Default Layout" view and a
        // template-rendered slip print identical rows and identical totals for one employee.
        const {
            earnings,
            deductions,
            grossSalary,
            totalDeduction,
            netSalary,
            effectivePaidDays,
            effectiveProRateFactor,
        } = buildPayslipLines({
            salaryCalculation,
            employeeSalary,
            correctionMode: correctionMode || 'with',
        });

        const statutory = salaryCalculation.statutory || {};
        const netSalaryInWords = convertToWords(Math.round(netSalary));
        const displayPresentDays = effectivePaidDays;


        // ── Payslip presentation (Organization.payslipConfig) ─────────────────
        // Drives the letterhead logo, authorized signatory, system-generated note
        // and per-block visibility. All resolved server-side so the client renders
        // exactly what the org configured (and the logo bakes into the html2canvas PDF).
        const orgDoc = employee.organizationID; // populated Organization document
        const cfg = orgDoc?.payslipConfig || {};
        let companyLogo = '';
        const logoSource = cfg.logoSource || 'brandLogo';
        if (logoSource === 'logo') {
            companyLogo = orgDoc?.logo || '';
        } else if (logoSource === 'brandLogo') {
            companyLogo = (orgDoc?.brandLogo && orgDoc.brandLogo.trim())
                ? orgDoc.brandLogo
                : await resolveInheritedOrgString(orgDoc?.parentOrganization, 'brandLogo', '');
        } // 'none' → ''

        // Tax regime: employee preference → org StatutoryConfig → schema default ('New').
        let taxRegime = (employee.taxRegimePreference || '').trim();
        if (!taxRegime && orgDoc?._id) {
            const sc = await StatutoryConfig.findOne({ organizationID: orgDoc._id }).select('taxRegime').lean();
            taxRegime = sc?.taxRegime || 'New';
        }
        if (!taxRegime) taxRegime = 'New';

        const showNote = cfg.showSystemGeneratedNote !== false; // default true
        const on = (v) => v !== false; // per-block toggle: on unless explicitly false

        // Prepare response data
        const slipData = {
            employeeName: `${employee.firstname} ${employee.lastname || ''}`.trim().toUpperCase(),
            employeeID: employee.empCode || 'N/A',
            designation: employee.designation?.name || 'N/A',
            joiningDate: employee.joiningDate,
            bankAccountNumber: employee.bankAccountNumber || '-',
            bankName: employee.bankName || '-',
            ifscCode: employee.ifscCode || '-',
            bankBranch: employee.bankBranch || '-',
            panNumber: employee?.panNumber?.toUpperCase() || '-',
            uanNumber: employee?.uanNumber || '-',
            epfNumber: employee?.epfNumber || '-',
            esiNumber: employee?.esiNumber || '-',
            month: monthNum,
            year: yearNum,
            totalDaysInMonth: salaryCalculation.totalDaysInMonth || 30,
            presentDays: displayPresentDays,
            earnings: earnings,
            deductions: deductions,
            grossSalary: grossSalary,
            totalDeduction: totalDeduction,
            netSalary: netSalary,
            netSalaryInWords: netSalaryInWords,
            department: employee?.department?.name || '',
            organizationName: employee?.organizationID?.name || '',
            organizationAddress: employee?.organizationID?.Address || employee?.organizationID?.location?.address || '',
            correctionMode: correctionMode || 'with', // Include correction mode in response
            effectiveProRateFactor: effectiveProRateFactor,  // Use this for Earned column computation in frontend
            lopDays: salaryCalculation.lopDays || 0,
            // Present only when HR overrode the attendance-computed LOP via Revise Salary —
            // the employee can otherwise see a day count change with no explanation.
            manualLopReason: salaryCalculation.manualLopDays != null ? (salaryCalculation.manualLopReason || '') : null,
            autoLeaveDays: salaryCalculation.autoLeaveDays || 0,
            autoLeaveBreakdown: salaryCalculation.autoLeaveBreakdown || [],
            reimbursementAmount: salaryCalculation.reimbursementAmount || 0,
            taxableReimbursementAmount: salaryCalculation.taxableReimbursementAmount || 0,
            reimbursementBreakdown: salaryCalculation.reimbursementBreakdown || [],
            arrearAmount: salaryCalculation.arrearAmount || 0,
            // Statutory metadata — used by frontend for PAN nudge and TDS-adjustment notice
            statutory: {
                tds:                statutory.tds || 0,
                surcharge:          statutory.surcharge || 0,
                pfEmployee:         statutory.pfEmployee || 0,
                esiEmployee:        statutory.esiEmployee || 0,
                pt:                 statutory.pt || 0,
                lwfEmployee:        statutory.lwfEmployee || 0,
                pan206aaApplied:    !!statutory.pan206aaApplied,
                tdsWasReconciled:   !!statutory.tdsWasReconciled,
                perquisiteAmount:   statutory.perquisiteAmount || 0,
            },
            // Extra employee fields for richer layouts (Uneecops-style)
            gender:            employee.gender || '',
            location:          employee.workLocation || '',
            leavingDate:       employee.relievingDate || null,
            taxRegime,
            // ── Presentation (payslipConfig) ──────────────────────────────
            companyLogo,
            signatory: {
                name:           cfg.signatory?.name || '',
                designation:    cfg.signatory?.designation || '',
                signatureImage: cfg.signatory?.signatureImage || '',
            },
            systemGeneratedNote: showNote,
            systemGeneratedNoteText: showNote
                ? (String(cfg.systemGeneratedNoteText || '').trim() || DEFAULT_SYSTEM_NOTE)
                : '',
            // Org's chosen default templates (auto-selected in the preview dropdown).
            defaultTemplateId:    cfg.defaultTemplateId ? String(cfg.defaultTemplateId) : null,
            defaultTaxTemplateId: cfg.defaultTaxTemplateId ? String(cfg.defaultTaxTemplateId) : null,
            show: {
                leaveBalance:   on(cfg.show?.leaveBalance),
                uan:            on(cfg.show?.uan),
                pfNumber:       on(cfg.show?.pfNumber),
                esiNumber:      on(cfg.show?.esiNumber),
                bankAccount:    on(cfg.show?.bankAccount),
                ytdBlock:       on(cfg.show?.ytdBlock),
                taxComputation: on(cfg.show?.taxComputation),
                loanDetails:    on(cfg.show?.loanDetails),
            },
        };

        // PII_SECURITY_HARDENING_PLAN.md — DigitalBrandAI gap accounting: log only the "someone else
        // viewed this employee's salary/PAN/bank details" case, not every employee's routine
        // self-view of their own payslip (that would be noise, same reasoning the reveal
        // endpoint's Phase 3 note already applied — log the READ that actually matters).
        if (requestingUser._id.toString() !== employeeId) {
            logAction(req, "READ", "Salary", employeeId, "Employee",
                { organizationID: employee.organizationID?._id }, { organizationID: employee.organizationID?._id },
                `Viewed payslip data for ${employee.firstname || ""} ${employee.lastname || ""}`.trim())
        }

        // console.log('Returning salary slip data:', JSON.stringify(slipData, null, 2));

        return res.status(200).json({
            success: true,
            data: slipData
        });

    } catch (error) {
        // console.error("Error fetching salary slip data:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to fetch salary slip data"
        });
    }
};

// Helper function to convert number to words
function convertToWords(num) {
    const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
    const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
    const teens = ['Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];

    if (num === 0) return 'Zero';

    function convertLessThanThousand(n) {
        if (n === 0) return '';
        if (n < 10) return ones[n];
        if (n < 20) return teens[n - 10];
        if (n < 100) return tens[Math.floor(n / 10)] + (n % 10 !== 0 ? ' ' + ones[n % 10] : '');
        return ones[Math.floor(n / 100)] + ' Hundred' + (n % 100 !== 0 ? ' ' + convertLessThanThousand(n % 100) : '');
    }

    if (num < 1000) return convertLessThanThousand(num);

    const crore = Math.floor(num / 10000000);
    const lakh = Math.floor((num % 10000000) / 100000);
    const thousand = Math.floor((num % 100000) / 1000);
    const remainder = num % 1000;

    let result = '';
    if (crore > 0) result += convertLessThanThousand(crore) + ' Crore ';
    if (lakh > 0) result += convertLessThanThousand(lakh) + ' Lakh ';
    if (thousand > 0) result += convertLessThanThousand(thousand) + ' Thousand ';
    if (remainder > 0) result += convertLessThanThousand(remainder);

    return result.trim();
}

/**
 * Render a salary slip using a template from the Template Library.
 * POST /api/v1/salary-calculation/render-salary-slip-template
 * Body: { employeeId, month, year, templateId }
 * Returns: { success, html }
 */
export const HandleRenderSalarySlipTemplate = async (req, res) => {
    try {
        const { employeeId, month, year, templateId } = req.body;

        if (!employeeId || !month || !year || !templateId) {
            return res.status(400).json({ success: false, message: "employeeId, month, year, and templateId are required" });
        }

        const employee = await Employee.findById(employeeId).select('organizationID');
        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" });
        }

        // ── Access control (mirrors HandleGetSalarySlipData) ──────────────────
        // This endpoint renders a full payslip — and, for 'Tax Slip' templates, the
        // employee's entire tax computation. Without these guards any authenticated
        // caller could render ANY employee's slip by passing their id in the body.
        const requestingUser = req.user;
        if (requestingUser?.role === 'Employee' && String(requestingUser._id) !== String(employeeId)) {
            return res.status(403).json({ success: false, message: "You can only view your own salary slip" });
        }
        // Scoped principals (HR/Owner) may only render employees inside their org tree.
        // Admin has no req.ORGID and is intentionally unrestricted.
        if (req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowedOrgIds = [...(await resolveScopedOrgIds(req))];
            if (!allowedOrgIds.includes(String(employee.organizationID))) {
                return res.status(403).json({
                    success: false,
                    message: "Access denied: You do not have permission to view this employee's salary slip."
                });
            }
        }

        // The template must be a system default or belong to this employee's org —
        // otherwise a caller could render using another tenant's template.
        // (organizationID null = legacy/global template, allowed.)
        const { Template: TemplateModel } = await import('../models/Template.model.js');
        const tpl = await TemplateModel.findById(templateId).select('organizationID isSystemDefault').lean();
        if (!tpl) {
            return res.status(404).json({ success: false, message: "Template not found" });
        }
        if (!tpl.isSystemDefault && tpl.organizationID
            && String(tpl.organizationID) !== String(employee.organizationID)) {
            return res.status(403).json({ success: false, message: "Template does not belong to this organization" });
        }

        const salaryCalc = await SalaryCalculation.findOne({
            employee: employeeId,
            month: parseInt(month),
            year: parseInt(year)
        }).select('_id');

        if (!salaryCalc) {
            return res.status(404).json({ success: false, message: "Salary calculation not found for this period" });
        }

        const { generateDocument } = await import('../services/DocumentGenerator.service.js');

        const result = await generateDocument({
            templateID: templateId,
            employeeID: employeeId,
            orgID: employee.organizationID?.toString(),
            salaryCalcID: salaryCalc._id.toString(),
            outputFormat: 'pdf',
            module: 'payroll',
            referenceID: salaryCalc._id.toString(),
        });

        return res.status(200).json({
            success: true,
            html: result.html,
            documentId: result.document?._id
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || "Failed to render template" });
    }
};

/**
 * Get available slip templates for the org — both 'Salary Slip' and 'Tax Slip'.
 * GET /api/v1/salary-calculation/salary-slip-templates
 *
 * Org-scoped: a scoped principal (HR/Owner) sees only their own org's templates plus
 * system defaults. Admin (no req.ORGID) sees all — cross-tenant by design.
 */
export const HandleGetSalarySlipTemplates = async (req, res) => {
    try {
        const { Template } = await import('../models/Template.model.js');
        const query = {
            category: { $in: ['Salary Slip', 'Tax Slip'] },
            status: 'published',
        };
        if (req.ORGID) {
            // USE scope (which templates may this org use) — deliberately NOT the ACT-ON
            // helper's own+descendants semantics. Own org + shared/system defaults, PLUS any
            // explicitly granted org: an HR generating payslips for a granted sibling company
            // must be able to see that company's templates. Purely additive — an HR with no
            // grant resolves to just their own org, exactly as before.
            const grantedOrgIDs = (req.scopeOrganizationIDs || []).map(String);
            const scopeOrgIds = [String(req.ORGID), ...grantedOrgIDs];
            // A system-default row is further gated by `assignedOrganizationIDs` — same rule
            // as templateReadDenial/buildLetterScopeFilter (utils/letterScope.js): empty (or
            // absent) means unrestricted, non-empty means "published to specific companies
            // only." Without this, an Admin restricting a template via TemplateEditorPage's
            // "Assign to Organizations" picker had zero effect HERE — the org's own payslip
            // dropdown (this endpoint) would keep showing it to every tenant regardless,
            // even though the Template Library catalog page correctly hid it.
            query.$or = [
                { organizationID: { $in: scopeOrgIds } },
                {
                    $and: [
                        { $or: [{ isSystemDefault: true }, { organizationID: null }] },
                        { $or: [
                            { assignedOrganizationIDs: { $exists: false } },
                            { assignedOrganizationIDs: { $size: 0 } },
                            { assignedOrganizationIDs: { $in: scopeOrgIds } },
                        ] },
                    ],
                },
            ];
        }
        const templates = await Template.find(query)
            .select('name description category isSystemDefault').lean();

        return res.status(200).json({ success: true, data: templates });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};
