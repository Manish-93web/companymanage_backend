import XLSX from 'xlsx';
import { Department } from '../models/Department.model.js';
import { Designation } from '../models/Designation.model.js';
import { Employee } from '../models/Employee.model.js';
import { Organization } from '../models/Organization.model.js';
import bcrypt from 'bcrypt';
import { logAction } from '../utils/logger.js';
import { assignPoliciesForNewEmployee } from '../utils/policyUtils.js';
import { generateEmployeeCode } from '../utils/empCodeGenerator.js';
import { checkEmployeeDuplicates, resolveRefByName, buildEmployeeDoc, normalizeExtendedProfile, findMissingEmployeeFields, resolveEmploymentType, DEFAULT_TEMP_PASSWORD } from '../utils/employeeFactory.js';
import { normalizePunchModeCell } from '../utils/attendancePolicy.js';
import { EMPLOYMENT_TYPES } from '../config/enums.js';
import { createOrgEntity, normalizeKey } from '../utils/orgEntityFactory.js';
import { resolveInheritedOrgFlag, fetchEntireTreeIds } from '../utils/hierarchy.js';
import { guardOrgScope } from '../utils/orgScopeGuard.js';

import dayjs from 'dayjs';
import customParseFormat from 'dayjs/plugin/customParseFormat.js';

dayjs.extend(customParseFormat);

// Helper to parse dates from various formats
const parseDateValue = (value) => {
    if (!value) return undefined;

    // Handle JS Date objects (returned by xlsx when cellDates: true is set,
    // e.g. from formula cells like =DATE(2026,1,1) or date-formatted cells)
    if (value instanceof Date) {
        return isNaN(value.getTime()) ? undefined : value;
    }

    // Handle Excel Serial Number (e.g., 43328 for 16-08-2018)
    // Excel base date is Dec 30, 1899.
    // We check for reasonable range (e.g., > 25569 which is 1970, < 60000 which is 2064)
    if (typeof value === 'number') {
        const EXCEL_EPOCH_DIFF = 25569; // Days between 1900-01-01 and 1970-01-01 (approx)
        const MS_PER_DAY = 86400 * 1000;
        
        // If it looks like an Excel serial number for a recent/future year
        if (value > 20000 && value < 70000) {
            // Excel's epoch is slightly off (leap year bug 1900), usually (value - 25569) works for post-1970
            return new Date((value - 25569) * MS_PER_DAY);
        }
        // If strict timestamp (MS since 1970)
        return new Date(value);
    }

    // Handle Strings
    if (typeof value === 'string') {
        const cleanValue = value.trim();
        if (!cleanValue) return undefined;

        // Common formats in India/Excel
        const formats = [
            "DD/MM/YYYY", "DD-MM-YYYY", "DD.MM.YYYY",
            "DD/MM/YY", "DD-MM-YY", "DD.MM.YY",
            "YYYY-MM-DD", "YYYY/MM/DD",
            "MM/DD/YYYY", "MM-DD-YYYY"
        ];

        // Try strict parsing first
        for (const fmt of formats) {
            const d = dayjs(cleanValue, fmt, true);
            if (d.isValid()) {
                return d.toDate();
            }
        }
        
        // Fallback to standard parsing
        const d = dayjs(cleanValue);
        if (d.isValid()) return d.toDate();
    }

    return undefined;
};

// Helper to safely convert any cell value to a clean string.
// Handles: JS numbers (from Excel number-type cells or formula results),
// JS Date objects (from cellDates:true), and strings.
// Large integers (bank account numbers) are returned without scientific notation.
const safeStr = (val) => {
    if (val === null || val === undefined || val === '') return '';
    if (val instanceof Date) return val.toISOString();
    if (typeof val === 'number') {
        // Avoid scientific notation (e.g. 9.88e9 → "9880000000")
        if (Number.isInteger(val)) return String(val);
        // For very large numbers that may lose precision, keep the raw representation
        return val.toLocaleString('fullwide', { useGrouping: false });
    }
    return String(val).trim();
};

// Import Departments from Excel
export const HandleImportDepartments = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: "No file uploaded" });
        }

        const workbook = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true, cellFormula: false });
        const sheetName = workbook.SheetNames[0];
        const worksheet = workbook.Sheets[sheetName];
        const data = XLSX.utils.sheet_to_json(worksheet, { defval: "" });

        if (!data || data.length === 0) {
            return res.status(400).json({ success: false, message: "Excel file is empty" });
        }

        const results = {
            success: [],
            failed: [],
            skipped: []
        };

        // Name→id map for parent (sub-department) resolution: pre-existing departments +
        // any created earlier in THIS sheet. Parent rows should appear before their children.
        const existingDepts = await Department.find({ organizationID: req.ORGID }).select("name _id").lean();
        const deptNameToId = new Map(existingDepts.map(d => [normalizeKey(d.name), d._id]));

        for (const row of data) {
            const name = row['Name'] || row['name'] || row['Department Name'];
            const description = row['Description'] || row['description'] || row['Department Description'] || '';
            const code = safeStr(row['Code'] || row['code'] || row['Abbreviation'] || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
            const parentName = safeStr(row['parentDepartmentName'] || row['Parent Department'] || row['parentDepartment'] || row['Parent'] || '');
            const sanctionedHeadcountRaw = row['sanctionedHeadcount'] ?? row['Sanctioned Headcount'] ?? '';

            if (!name) {
                results.failed.push({
                    identifier: "Unknown Row",
                    reason: "Department Name is required"
                });
                continue;
            }

            // Blank/absent = not budgeted (null), same as the single-create dialog's default.
            // A non-blank value must be a real non-negative number, same rule as
            // HandleCreateDepartment/HandleUpdateDepartment enforce for the same field.
            let sanctionedHeadcount = null;
            if (safeStr(sanctionedHeadcountRaw) !== '') {
                const n = Number(sanctionedHeadcountRaw);
                if (!Number.isFinite(n) || n < 0) {
                    results.failed.push({ identifier: name.trim(), reason: "Sanctioned Headcount must be a non-negative number" });
                    continue;
                }
                sanctionedHeadcount = n;
            }

            // Resolve parent (sub-department) by name within this org (space-insensitive).
            let parentId = null;
            if (parentName) {
                parentId = deptNameToId.get(normalizeKey(parentName)) || null;
                if (!parentId) {
                    results.skipped.push({ identifier: name.trim(), reason: `Parent department '${parentName}' not found — list the parent earlier in the sheet or ensure it already exists` });
                    continue;
                }
            }

            try {
                const result = await createOrgEntity(Department,
                    {
                        name: name.trim(), description: description.trim() || 'No description', code, organizationID: req.ORGID, isSystemDefault: false, parent: parentId,
                        // Excel column `punchMode` (dropdown in the template). Blank/unrecognised → 'Inherit'.
                        extraFields: { punchMode: normalizePunchModeCell(row['punchMode'] || row['Punch Mode'] || row['PUNCHMODE']), sanctionedHeadcount },
                    },
                    { parentField: "parentDepartment", label: "Department" });
                if (!result.ok) { results.skipped.push({ identifier: name.trim(), reason: result.message }); continue; }
                results.success.push({ name: result.entity.name, id: result.entity._id });
                deptNameToId.set(normalizeKey(result.entity.name), result.entity._id); // register for child rows
            } catch (error) {
                results.failed.push({ identifier: name.trim(), reason: error.message });
            }
        }

        const summary = `Import result: ${results.success.length} Success, ${results.skipped.length} Skipped, ${results.failed.length} Failed`;

        logAction(req, "BULK_CREATE", "Import", null, "Department", {},
            { imported: results.success.length, skipped: results.skipped.length, failed: results.failed.length },
            `Departments import: ${summary}`);

        return res.status(200).json({
            success: true,
            message: summary,
            details: results
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
};

// Import Designations from Excel
export const HandleImportDesignations = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: "No file uploaded" });
        }

        const workbook = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true, cellFormula: false });
        const sheetName = workbook.SheetNames[0];
        const worksheet = workbook.Sheets[sheetName];
        const data = XLSX.utils.sheet_to_json(worksheet, { defval: "" });

        if (!data || data.length === 0) {
            return res.status(400).json({ success: false, message: "Excel file is empty" });
        }

        const results = {
            success: [],
            failed: [],
            skipped: []
        };

        // Name→id map for parent (sub-designation) resolution: pre-existing designations +
        // any created earlier in THIS sheet. Parent rows should appear before their children.
        const existingDesigs = await Designation.find({ organizationID: req.ORGID }).select("name _id").lean();
        const desigNameToId = new Map(existingDesigs.map(d => [normalizeKey(d.name), d._id]));

        for (const row of data) {
            const name = row['Name'] || row['name'] || row['Designation Name'];
            const description = row['Description'] || row['description'] || row['Designation Description'] || '';
            const code = safeStr(row['Code'] || row['code'] || row['Abbreviation'] || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
            const parentName = safeStr(row['parentDesignationName'] || row['Parent Designation'] || row['parentDesignation'] || row['Parent'] || '');

            if (!name) {
                results.failed.push({
                    identifier: "Unknown Row",
                    reason: "Designation Name is required"
                });
                continue;
            }

            // Resolve parent (sub-designation) by name within this org (space-insensitive).
            let parentId = null;
            if (parentName) {
                parentId = desigNameToId.get(normalizeKey(parentName)) || null;
                if (!parentId) {
                    results.skipped.push({ identifier: name.trim(), reason: `Parent designation '${parentName}' not found — list the parent earlier in the sheet or ensure it already exists` });
                    continue;
                }
            }

            try {
                const result = await createOrgEntity(Designation,
                    {
                        name: name.trim(), description: description.trim() || 'No description', code, organizationID: req.ORGID, isSystemDefault: false, parent: parentId,
                        // Excel column `punchMode` (dropdown in the template). Blank/unrecognised → 'Inherit'.
                        extraFields: { punchMode: normalizePunchModeCell(row['punchMode'] || row['Punch Mode'] || row['PUNCHMODE']) },
                    },
                    { parentField: "parentDesignation", label: "Designation" });
                if (!result.ok) { results.skipped.push({ identifier: name.trim(), reason: result.message }); continue; }
                results.success.push({ name: result.entity.name, id: result.entity._id });
                desigNameToId.set(normalizeKey(result.entity.name), result.entity._id); // register for child rows
            } catch (error) {
                results.failed.push({ identifier: name.trim(), reason: error.message });
            }
        }

        const summary = `Import result: ${results.success.length} Success, ${results.skipped.length} Skipped, ${results.failed.length} Failed`;

        logAction(req, "BULK_CREATE", "Import", null, "Designation", {},
            { imported: results.success.length, skipped: results.skipped.length, failed: results.failed.length },
            `Designations import: ${summary}`);

        return res.status(200).json({
            success: true,
            message: summary,
            details: results
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
};

// Import Employees from Excel
export const HandleImportEmployees = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: "No file uploaded" });
        }

        const workbook = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true, cellFormula: false });
        const sheetName = workbook.SheetNames[0];
        const worksheet = workbook.Sheets[sheetName];

        // Read headers directly from the first row to ensure we capture all columns even if data is empty
        const sheetData = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: "" });
        const uploadedHeadersRaw = (sheetData.length > 0 && Array.isArray(sheetData[0])) ? sheetData[0] : [];
        const uploadedHeadersLower = uploadedHeadersRaw.map(header => String(header).toLowerCase().trim());

        const data = XLSX.utils.sheet_to_json(worksheet, { defval: "" });

        if (!data || data.length === 0) {
            return res.status(400).json({ success: false, message: "Excel file is empty" });
        }

        const targetOrgID = req.ORGID || req.body.organizationID || req.query.organizationID;
        // Multipart form values arrive as strings — "true"/"1" both mean opt-in.
        const autoGenerateEmpCodes = ["true", "1", true, 1].includes(req.body.autoGenerateEmpCodes);
        if (!targetOrgID) {
            return res.status(400).json({ success: false, message: "Organization ID is required for import" });
        }

        const organization = await Organization.findById(targetOrgID);
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" });
        }

        // Explicit guard (was previously implicit only — safe by coincidence, since
        // req.ORGID short-circuits req.body.organizationID away from any non-Admin caller
        // above. Made explicit so a future reordering of that line can't silently reopen
        // this the way every other employee-create path already guards itself).
        if (!(await guardOrgScope(req, res, targetOrgID))) return;

        // Get hierarchy scope (Current Org + Ancestors) for dependency lookup
        let orgScope = [targetOrgID.toString()];
        try {
             const { fetchAncestorOrganizationIds } = await import('../utils/hierarchy.js');
             const ancestors = await fetchAncestorOrganizationIds(targetOrgID);
             orgScope = [...new Set([...orgScope, ...ancestors.map(id => id.toString())])];
        } catch (err) {
            console.warn("Failed to fetch ancestors:", err);
        }

        // Pre-fetch dept/desig across the hierarchy once (shared cache-based resolver, no per-row DB hits)
        const orgDepartments = await Department.find({ organizationID: { $in: orgScope } }).lean();
        const orgDesignations = await Designation.find({ organizationID: { $in: orgScope } }).lean();

        const results = {
            success: [],
            failed: [],
            skipped: []
        };

        const requiredHeaders = [
            "firstname", "lastname", "email", "password", "contactnumber",
            "departmentName", "designationName", "joiningDate", "gender", "maritalStatus",
            "bankAccountNumber", "bankName", "panNumber", "uanNumber", "epfNumber", "esiNumber", "aadharNumber"
        ];

        // Check if important headers are missing (Optional safety check)
        // We rely on the user having the template, but this warns us internally or could be used for user feedback
        const missingHeaders = requiredHeaders.filter(h => !uploadedHeadersLower.includes(h.toLowerCase()));
        if (missingHeaders.length > 5) {
             // Just a log or loose check, we continue processing
        }

        for (const row of data) {
            // Use safeStr for all fields to handle Excel number-type cells,
            // formula results, and Date objects uniformly.
            const firstname = safeStr(row['firstname'] || row['First Name']);
            const lastname = safeStr(row['lastname'] || row['Last Name']);
            const email = safeStr(row['email'] || row['Email']).toLowerCase();
            const password = safeStr(row['password'] || row['Password']) || DEFAULT_TEMP_PASSWORD;
            const contactnumber = safeStr(row['contactnumber'] || row['Contact Number'] || row['Contact']);
            const departmentName = safeStr(row['departmentName'] || row['Department']);
            const designationName = safeStr(row['designationName'] || row['Designation']);
            const joiningDate = row['joiningDate'] || row['Joining Date'] || ''; // kept raw for parseDateValue
            const gender = safeStr(row['gender'] || row['Gender']);
            const maritalStatus = safeStr(row['maritalStatus'] || row['Marital Status']);
            const bankAccountNumber = safeStr(row['bankAccountNumber'] || row['Bank Account Number']);
            const bankName = safeStr(row['bankName'] || row['Bank Name']);
            const panNumber = safeStr(row['panNumber'] || row['PAN Number']);
            const uanNumber = safeStr(row['uanNumber'] || row['UAN Number']);
            const epfNumber = safeStr(row['epfNumber'] || row['EPF Number']);
            const esiNumber = safeStr(row['esiNumber'] || row['ESI Number']);
            const aadharNumber = safeStr(row['aadharNumber'] || row['Aadhar Number'] || row['Aadhar']);
            const biometricId = safeStr(row['biometricId'] || row['Biometric ID'] || row['Biometric Id'] || '');
            // Optional: preserve an existing code when migrating from another system.
            // Blank → auto-generated from the org's Employee Code format.
            const providedEmpCode = safeStr(row['empCode'] || row['Emp Code'] || row['Employee Code'] || '');

            // New optional fields
            const dateOfBirth = row['dateOfBirth'] || row['Date of Birth'] || row['DOB'] || '';
            const bloodGroup = safeStr(row['bloodGroup'] || row['Blood Group'] || '');
            const nationality = safeStr(row['nationality'] || row['Nationality'] || '');
            const fatherName = safeStr(row['fatherName'] || row['Father Name'] || '');
            const emergencyContactName = safeStr(row['emergencyContactName'] || row['Emergency Contact Name'] || '');
            const emergencyContactPhone = safeStr(row['emergencyContactPhone'] || row['Emergency Contact Phone'] || '');
            const emergencyContactRelation = safeStr(row['emergencyContactRelation'] || row['Emergency Contact Relation'] || '');
            const passportNumber = safeStr(row['passportNumber'] || row['Passport Number'] || '');
            const drivingLicenseNumber = safeStr(row['drivingLicenseNumber'] || row['Driving License Number'] || '');
            const highestQualification = safeStr(row['highestQualification'] || row['Highest Qualification'] || '');
            const university = safeStr(row['university'] || row['University'] || '');
            const yearOfPassing = row['yearOfPassing'] || row['Year of Passing'] || '';
            const noticePeriodDays = row['noticePeriodDays'] || row['Notice Period Days'] || '';
            const probationPeriodDays = row['probationPeriodDays'] || row['Probation Period Days'] || '';
            const ifscCode = safeStr(row['ifscCode'] || row['IFSC Code'] || '');
            const bankBranch = safeStr(row['bankBranch'] || row['Bank Branch'] || '');

            // Validate mandatory fields — shared with bulk-create (utils/employeeFactory.js)
            // so the two import paths can't drift apart.
            const missingFields = findMissingEmployeeFields({
                firstname, empCode: providedEmpCode, contactnumber, email, aadharNumber,
                departmentName, designationName, joiningDate, dateOfBirth, gender,
                bankAccountNumber
            }, { autoGenerateEmpCodes });

            if (missingFields.length > 0) {
                results.failed.push({ 
                    identifier: email || firstname || "Unknown Row", 
                    reason: `Missing required fields: ${missingFields.join(", ")}` 
                });
                continue;
            }

            try {
                // Active-uniqueness (email / contact / aadhar) — shared with single + bulk.
                const dupe = await checkEmployeeDuplicates({ email, contactnumber, aadharNumber }, { requireAadharLength: true });
                if (!dupe.ok) {
                    // email/contact dupe → skip; aadhar (format or active dupe) → fail (import's original behavior)
                    if (dupe.field === 'email' || dupe.field === 'contact') results.skipped.push({ identifier: email, reason: dupe.message });
                    else results.failed.push({ identifier: email, reason: dupe.message });
                    continue;
                }

                // Resolve Department / Designation by name within the org hierarchy (shared resolver, nearest-org first)
                const department = resolveRefByName(departmentName, orgDepartments, orgScope);
                if (!department) {
                    results.failed.push({ identifier: email, reason: `Department '${String(departmentName).trim()}' not found in hierarchy` });
                    continue;
                }

                const designation = resolveRefByName(designationName, orgDesignations, orgScope);
                if (!designation) {
                    results.failed.push({ identifier: email, reason: `Designation '${String(designationName).trim()}' not found in hierarchy` });
                    continue;
                }

                // Employee code: honour an explicit one (migration), else generate. The DB index
                // is {organizationID, empCode}, so a group-scoped clash would slip through
                // silently — check the same scope the generator uses so both agree.
                const customEmpCode = providedEmpCode && providedEmpCode.trim() ? providedEmpCode.trim() : null;
                if (customEmpCode) {
                    const groupUnique = await resolveInheritedOrgFlag(targetOrgID, 'enforceGroupUniqueEmpCodes', false);
                    const codeScope = groupUnique ? await fetchEntireTreeIds(targetOrgID) : [targetOrgID];
                    const taken = await Employee.findOne({
                        organizationID: { $in: codeScope },
                        empCode: customEmpCode
                    }).select('_id').lean();
                    if (taken) {
                        results.failed.push({
                            identifier: email,
                            reason: `Employee code '${customEmpCode}' is already in use${groupUnique ? ' within this organization group' : ' in this organization'}`
                        });
                        continue;
                    }
                }
                // Contractual basis (Intern/Contract/…). Validated BEFORE the row is created:
                // resolveEmploymentType returns null only for a non-blank unrecognised value, and
                // that fails the row with a stated reason rather than quietly falling back to
                // Full-time — a typo'd "Intrn" landing on the default would put an intern into
                // every headcount report as a permanent employee.
                const rawEmploymentType = safeStr(row['employmentType'] || row['Employment Type']);
                const employmentType = resolveEmploymentType(rawEmploymentType);
                if (employmentType === null) {
                    results.failed.push({
                        identifier: email,
                        reason: `Employment Type '${rawEmploymentType}' is not recognized. Use one of: ${EMPLOYMENT_TYPES.join(', ')}`
                    });
                    continue;
                }

                const empCode = customEmpCode || await generateEmployeeCode(targetOrgID, { departmentId: department._id, designationId: designation._id });
                const hashedPassword = await bcrypt.hash(String(password), 10);

                // Shared field map (single source of truth) — same buildEmployeeDoc used by single + bulk.
                // Extended greytHR/Keka + policy columns (all optional). normalizeExtendedProfile
                // handles date/number/boolean coercion (Yes/No, 1/0, etc.) uniformly.
                const extRow = {
                    salutation: safeStr(row['salutation'] || row['Salutation']),
                    middleName: safeStr(row['middleName'] || row['Middle Name']),
                    displayName: safeStr(row['displayName'] || row['Display Name']),
                    personalEmail: safeStr(row['personalEmail'] || row['Personal Email']),
                    alternateContactNumber: safeStr(row['alternateContactNumber'] || row['Alternate Contact'] || row['Alternate Contact Number']),
                    placeOfBirth: safeStr(row['placeOfBirth'] || row['Place of Birth']),
                    religion: safeStr(row['religion'] || row['Religion']),
                    casteCategory: safeStr(row['casteCategory'] || row['Category'] || row['Caste Category']),
                    motherName: safeStr(row['motherName'] || row['Mother Name']),
                    marriageDate: parseDateValue(row['marriageDate'] || row['Marriage Date'] || '') || null,
                    physicallyChallenged: safeStr(row['physicallyChallenged'] || row['Physically Challenged']),
                    disabilityType: safeStr(row['disabilityType'] || row['Disability Type']),
                    disabilityPercentage: row['disabilityPercentage'] || row['Disability %'] || row['Disability Percentage'] || '',
                    internationalWorker: safeStr(row['internationalWorker'] || row['International Worker']),
                    voterIDNumber: safeStr(row['voterIDNumber'] || row['Voter ID']),
                    nameAsPerAadhaar: safeStr(row['nameAsPerAadhaar'] || row['Name as per Aadhaar']),
                    nameAsPerPAN: safeStr(row['nameAsPerPAN'] || row['Name as per PAN']),
                    accountType: safeStr(row['accountType'] || row['Account Type']),
                    paymentMode: safeStr(row['paymentMode'] || row['Payment Mode']),
                    workLocation: safeStr(row['workLocation'] || row['Work Location']),
                    costCenter: safeStr(row['costCenter'] || row['Cost Center']),
                    businessUnit: safeStr(row['businessUnit'] || row['Business Unit']),
                    taxRegimePreference: safeStr(row['taxRegimePreference'] || row['Tax Regime']),
                    pfOptOut: safeStr(row['pfOptOut'] || row['PF Opt-Out']),
                    esiManualExempt: safeStr(row['esiManualExempt'] || row['ESI Manual Exempt']),
                    tdsManualExempt: safeStr(row['tdsManualExempt'] || row['TDS Manual Exempt']),
                    covidVaccination: {
                        vaccinated: safeStr(row['covidVaccinated'] || row['COVID Vaccinated']),
                        vaccineName: safeStr(row['covidVaccineName'] || row['Vaccine Name']),
                        doses: row['covidDoses'] || row['Vaccine Doses'] || '',
                        firstDoseDate: parseDateValue(row['covidFirstDoseDate'] || row['1st Dose Date'] || '') || null,
                        secondDoseDate: parseDateValue(row['covidSecondDoseDate'] || row['2nd Dose Date'] || '') || null,
                    },
                    weeklyOffEligibility: safeStr(row['weeklyOffEligibility'] || row['Weekly-Off Eligibility']),
                    // These 6 were already whitelisted in EMPLOYEE_IMPORT_KNOWN_COLUMNS and handled by
                    // normalizeExtendedProfile — but never actually read out of the raw row here, so a
                    // matching Excel column was silently ignored despite being accepted as "known".
                    weeklyOffWorkPolicy: safeStr(row['weeklyOffWorkPolicy'] || row['Weekly Off Work Policy']),
                    holidayWorkPolicy: safeStr(row['holidayWorkPolicy'] || row['Holiday Work Policy']),
                    attendanceTracking: safeStr(row['attendanceTracking'] || row['Attendance Tracking']),
                    attendanceExemptionReason: safeStr(row['attendanceExemptionReason'] || row['Attendance Exemption Reason'] || row['Exemption Reason']),
                    payrollApplicable: safeStr(row['payrollApplicable'] || row['Payroll Applicable'] || row['Include in Payroll']),
                    punchModeOverride: safeStr(row['punchModeOverride'] || row['Punch Mode Override']),
                    ot_enabled: safeStr(row['ot_enabled'] || row['OT Enabled'] || row['Overtime Enabled']),
                    employmentType,
                };

                const employeeData = buildEmployeeDoc(
                    {
                        firstname,
                        lastname,
                        email, // already lowercased by safeStr above
                        contactnumber, // already safeStr'd
                        organizationID: targetOrgID,
                        joiningDate: parseDateValue(joiningDate),
                        gender, maritalStatus,
                        bankAccountNumber, bankName, panNumber, uanNumber, epfNumber, esiNumber,
                        aadharNumber,
                        biometricId,
                        dateOfBirth: parseDateValue(dateOfBirth) || null,
                        bloodGroup, nationality, fatherName,
                        spouseName: safeStr(row['spouseName'] || row['Spouse Name'] || ''),
                        emergencyContactName, emergencyContactPhone, emergencyContactRelation,
                        passportNumber, drivingLicenseNumber,
                        highestQualification, university,
                        yearOfPassing: yearOfPassing ? parseInt(yearOfPassing) || null : null,
                        noticePeriodDays: noticePeriodDays ? parseInt(noticePeriodDays) || 0 : 0,
                        probationPeriodDays: probationPeriodDays ? parseInt(probationPeriodDays) || 0 : 0,
                        ifscCode, bankBranch,
                        ...normalizeExtendedProfile(extRow),
                    },
                    { department: department._id, designation: designation._id, jobGrade: null },
                    { passwordHash: hashedPassword, role: "Employee", empCode, status: "Active" }
                );

                const newEmployee = await Employee.create(employeeData);

                // Assign all applicable active policies to this new joiner (fire-and-forget)
                assignPoliciesForNewEmployee(newEmployee)

                // Associations — add employee to dept/designation/org.
                // (resolveRefByName returns lean docs, so use updateOne rather than doc.save())
                await Department.updateOne({ _id: department._id }, { $addToSet: { employees: newEmployee._id } });
                await Designation.updateOne({ _id: designation._id }, { $addToSet: { employees: newEmployee._id } });
                organization.employees.push(newEmployee._id);

                results.success.push({
                    name: `${firstname} ${lastname}`.trim(),
                    email: newEmployee.email,
                    empCode: newEmployee.empCode
                });
            } catch (error) {
                results.failed.push({ 
                    identifier: email || firstname, 
                    reason: error.message 
                });
            }
        }

        await organization.save();

        const summary = `Import result: ${results.success.length} Success, ${results.skipped.length} Skipped, ${results.failed.length} Failed`;

        logAction(req, "BULK_CREATE", "Import", null, "Employee", {},
            { imported: results.success.length, skipped: results.skipped.length, failed: results.failed.length },
            `Employees import: ${summary}`);

        return res.status(200).json({
            success: true,
            message: summary,
            details: results
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
};

