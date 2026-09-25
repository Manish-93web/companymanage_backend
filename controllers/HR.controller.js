import { Department } from "../models/Department.model.js"
import { HumanResources } from "../models/HR.model.js"
import { Organization } from "../models/Organization.model.js"
import { Employee } from "../models/Employee.model.js"
import { PermissionAssignment } from "../models/PermissionAssignment.model.js"
import { Role } from "../models/Role.model.js"
import { guardOrgScope, isOrgInScope, resolveScopedOrgIds } from "../utils/orgScopeGuard.js"
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds } from "../utils/hierarchy.js"
import { logAction } from "../utils/logger.js"
import { syncLinkedEmployeeFromHR } from "../utils/hrEmployeeLinkSync.js"
import bcrypt from 'bcrypt'
import { GenerateVerificationToken } from "../utils/generateverificationtoken.js"
import { SendVerificationEmail } from "../mailtrap/emails.js"
import { resolveMaskingContext, resolveMaskedFieldsForEmployee, maskResponseData } from "../utils/authUtils.js"
import { buildHRUsersWorkbook } from "../utils/hrUsersExportExcel.js"
import { createAndLinkEmployeeForHR } from "./Owner.controller.js"

// ─────────────────────────────────────────────
// HR CRUD relocated from Admin.controller.js — Phase 4 of
// ADMIN_CONTROLLER_MODULARIZATION_PLAN.md. Pure move, zero logic change, except one rename:
// Admin.controller.js's HandleUpdateHR → HandleUpdateHRByAdmin below, since this file already
// has its own (different, self-service) HandleUpdateHR — see that export's own comment for why
// they're genuinely two different handlers, not a duplicate to collapse.
// ─────────────────────────────────────────────

export const HandleAllHR = async (req, res) => {
    try {
        // ── Org scoping ──
        //
        // `?organizationID=` asks about a SPECIFIC org. Needed because a platform Admin
        // carries NO req.ORGID by design (they are cross-tenant), so the old unconditional
        // `{ organizationID: req.ORGID }` matched `organizationID: undefined` and returned
        // an EMPTY list for them — with no explanation. Scope-guarded, so this widens what
        // you can ASK about, never what you may see.
        //
        // `?includeDescendants=true` extends the result down the group tree, which is what
        // a parent-company HR expects when they manage subsidiaries.
        //
        // ⚠️ DESCENDANTS ARE OPT-IN, NOT THE DEFAULT, and that is deliberate. Several
        // pages use this endpoint as their own ORG CONTEXT and read `hrProfiles[0]`
        // (AttendancePage, HRShiftReports, AttendanceReportView). Making descendants the
        // default would let `[0]` become an HR of a CHILD company, silently switching the
        // organization those pages report on — a much worse bug than the one being fixed.
        // Callers that genuinely manage the group opt in.
        const requestedOrg = req.query.organizationID
        const includeDescendants = req.query.includeDescendants === "true"

        let orgFilter
        const baseOrg = requestedOrg || req.ORGID || null
        if (requestedOrg && !(await guardOrgScope(req, res, requestedOrg))) return

        if (baseOrg) {
            if (includeDescendants) {
                const descendants = await fetchDescendantOrganizationIds(baseOrg)
                orgFilter = { organizationID: { $in: [baseOrg, ...descendants] } }
            } else {
                orgFilter = { organizationID: baseOrg }
            }
        } else {
            // Admin with no org named: cross-tenant by design, same rule as
            // HandleAllTemplates. They narrow it with ?organizationID.
            orgFilter = {}
        }

        const HR = await HumanResources.find(orgFilter).populate("department").populate("organizationID")
            .select("-password -verificationtoken -resetpasswordtoken")

        // Add organizationName field to each HR record
        const HRWithOrganizationName = HR.map(hr => ({
            ...hr.toObject(),
            organizationName: hr.organizationID?.name || null
        }));
        
        return res.status(200).json({ success: true, message: "All Human Resources Found Successfully", data: HRWithOrganizationName })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

export const HandleHR = async (req, res) => {
    try {
        const { HRID } = req.params
        // Was exact-org (`organizationID: req.ORGID`) while HandleAllHR's list uses the org
        // tree — so a parent-org HR could SEE a child-org HR in the list but got 404 opening
        // them. isOrgInScope is the shared guard (own tree ∪ grant); docs/ORG_SCOPE.md.
        const HR = await HumanResources.findOne({ _id: HRID }).populate("organizationID")
            .select("-password -verificationtoken -resetpasswordtoken")

        if (!HR || !(await isOrgInScope(req, HR.organizationID?._id ?? HR.organizationID))) {
            return res.status(404).json({ success: false, message: "HR Record Not Found" })
        }

        // Add organizationName field to HR record
        const hrObj = {
            ...HR.toObject(),
            organizationName: HR.organizationID?.name || null
        };

        return res.status(200).json({ success: true, message: "Human Resources Found Successfully", data: hrObj })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

export const HandleUpdateHR = async (req, res) => {
    try {
        const { HRID, Updatedata, OrganizationData } = req.body

        if (!HRID || !Updatedata) {
            return res.status(400).json({ success: false, message: "Missing HRID or Updatedata" })
        }

        const existingHR = await HumanResources.findById(HRID)
        if (!existingHR) {
            return res.status(404).json({ success: false, message: "HR Record Not Found" })
        }
        if (!(await guardOrgScope(req, res, existingHR.organizationID))) return;

        // linkedEmployeeID is a system-set cross-reference (Admin create-flow / the Phase 2
        // link action) — never settable through this generic self-service update, which passes
        // whatever the client sends straight through to $set. `status` is the Active/Inactive
        // deactivation switch — an HR must never be able to reactivate (or deactivate) their
        // own account through their own self-service profile edit; only the privileged
        // HandleUpdateHRByAdmin below (moved here from Admin.controller.js) may set it.
        const { linkedEmployeeID: _ignoredLinkedEmployeeID, status: _ignoredStatus, ...safeUpdatedata } = Updatedata

        const updatedHR = await HumanResources.findByIdAndUpdate(HRID, safeUpdatedata, { new: true }).populate("organizationID")
            .select("-password -verificationtoken -resetpasswordtoken")

        if (!updatedHR) {
            return res.status(404).json({ success: false, message: "HR Record Not Found" })
        }

        // Phase 3 of the HR<->Employee link — keep the linked Employee's identity fields
        // (if any changed here) in sync. No-op when there is no link, or when this update
        // didn't touch firstname/lastname/contactnumber.
        await syncLinkedEmployeeFromHR(updatedHR, safeUpdatedata)

        // Update organization if OrganizationData is provided
        if (OrganizationData && updatedHR.organizationID) {
            const organizationUpdateData = {};
            if (OrganizationData.gstNo !== undefined) {
                organizationUpdateData.gstNo = OrganizationData.gstNo;
            }
            if (OrganizationData.Address !== undefined) {
                organizationUpdateData.Address = OrganizationData.Address;
            }
            
            if (Object.keys(organizationUpdateData).length > 0) {
                await Organization.findByIdAndUpdate(updatedHR.organizationID._id, organizationUpdateData, { new: true });
                // Re-populate to get updated organization data
                await updatedHR.populate("organizationID");
            }
        }

        // Add organizationName field to updated HR record
        const hrObj = {
            ...updatedHR.toObject(),
            organizationName: updatedHR.organizationID?.name || null
        };

        logAction(req, "UPDATE", "HumanResources", HRID, "HumanResources", {}, Updatedata, `HR record updated`)
        return res.status(200).json({ success: true, message: "Human Resources Updated Successfully", data: hrObj })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

export const HandleDeleteHR = async (req, res) => {
    try {
        const { HRID } = req.params

        // Same widening as HandleHR above (own tree ∪ grant, not exact-org).
        const HR = await HumanResources.findOne({ _id: HRID })

        if (!HR || !(await isOrgInScope(req, HR.organizationID))) {
            return res.status(404).json({ success: false, message: "HR Record Not Found" })
        }


        if (HR.department) {

            const department = await Department.findById(HR.department)

            if (department && department.HumanResources.includes(HRID)) {
                const index = department.HumanResources.indexOf(HRID)
                department.HumanResources.splice(index, 1)
            }

            await department.save()
        }

        // MUST be the HR's OWN org, not req.ORGID. Previously these were always the same
        // (the lookup above was exact-org); now that a parent-org HR or a grant holder can
        // delete an HR belonging to another org, using req.ORGID here would splice the
        // caller's org roster instead of the deleted HR's — silently corrupting both.
        const organization = await Organization.findById(HR.organizationID)
        if (organization) {
            const idx = organization.HRs.indexOf(HRID)
            if (idx !== -1) organization.HRs.splice(idx, 1)
            await organization.save()
        }
        logAction(req, "DELETE", "HumanResources", HRID, "HumanResources", HR.toObject(), {}, `HR record deleted`)
        await HR.deleteOne()

        return res.status(200).json({ success: true, message: "Human Resources Deleted Successfully" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

export const HandleFixEmployeeCodes = async (req, res) => {
    try {
        const EMPLOYEE_CODE_PREFIX = "EMP"
        const EMPLOYEE_CODE_PAD_LENGTH = 4

        // Get organization
        const organization = await Organization.findById(req.ORGID)
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" })
        }

        // Get all employees for this organization, sorted by creation date
        const employees = await Employee.find({ 
            organizationID: req.ORGID,
            empCode: { $exists: true, $ne: null }
        })
            .sort({ createdAt: 1 }) // Sort by creation date to maintain order
            .select('_id firstname lastname email empCode createdAt')
            .lean()

        if (employees.length === 0) {
            return res.status(200).json({ 
                success: true, 
                message: "No employees found to fix",
                data: { fixed: 0, total: 0 }
            })
        }

        // Track used codes for this organization
        const usedCodes = new Set()
        let currentIndex = 1
        let fixedCount = 0
        const updates = []

        for (const emp of employees) {
            try {
                // Generate new code
                let newCode
                let attempts = 0
                const maxAttempts = 1000

                while (attempts < maxAttempts) {
                    newCode = `${EMPLOYEE_CODE_PREFIX}${String(currentIndex).padStart(EMPLOYEE_CODE_PAD_LENGTH, "0")}`
                    
                    // Check if code is already used in this batch or exists in DB
                    if (!usedCodes.has(newCode)) {
                        const existing = await Employee.findOne({
                            organizationID: req.ORGID,
                            empCode: newCode,
                            _id: { $ne: emp._id } // Exclude current employee
                        }).select('_id').lean()

                        if (!existing) {
                            break // Code is available
                        }
                    }
                    
                    currentIndex++
                    attempts++
                }

                if (attempts >= maxAttempts) {
                    console.error(`Could not generate unique code for employee ${emp.email}`)
                    continue
                }

                // Only update if code has changed
                if (emp.empCode !== newCode) {
                    updates.push({
                        updateOne: {
                            filter: { _id: emp._id },
                            update: { $set: { empCode: newCode } }
                        }
                    })
                    fixedCount++
                }

                usedCodes.add(newCode)
                currentIndex++

            } catch (error) {
                console.error(`Error updating employee ${emp.email}:`, error.message)
            }
        }

        // Bulk update all changes
        if (updates.length > 0) {
            await Employee.bulkWrite(updates)
        }

        return res.status(200).json({ 
            success: true, 
            message: `Employee codes fixed successfully for ${organization.name}`,
            data: { 
                fixed: fixedCount, 
                total: employees.length,
                organization: organization.name
            }
        })

    } catch (error) {
        console.error("Error fixing employee codes:", error)
        return res.status(500).json({ 
            success: false, 
            message: "Internal Server Error", 
            error: error.message
        })
    }
}

export const HandleCreateHR = async (req, res) => {
    try {
        const { firstname, lastname, email, password, contactnumber, organizationID, role, createEmployeeProfile, employeeRole, joiningDate, department, designation, aadharNumber, employeeOrganizationID } = req.body

        if (!firstname || !lastname || !email || !password || !contactnumber || !organizationID) {
            return res.status(400).json({ success: false, message: "All fields are required" })
        }
        // A linked Employee record must clear the SAME bar as one created from the Employees
        // page. Aadhaar feeds PF/ESI/Form-16 and department+designation drive employee-code
        // generation — a record missing them silently breaks payroll and statutory reports later.
        if (createEmployeeProfile) {
            if (!department) return res.status(400).json({ success: false, message: "Department is required to create the associated Employee profile" })
            if (!designation) return res.status(400).json({ success: false, message: "Designation is required to create the associated Employee profile" })
            if (!aadharNumber) return res.status(400).json({ success: false, message: "Aadhaar number is required to create the associated Employee profile" })
        }

        // Check if organization exists
        const organization = await Organization.findById(organizationID)
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" })
        }
        // Was missing entirely — an out-of-scope HR-Admin could plant a new HR account (with
        // whatever `role` they name) into ANY tenant. Admin bypasses by design.
        if (!(await guardOrgScope(req, res, organizationID))) return

        // Check if HR already exists
        const existingHR = await HumanResources.findOne({ email: email })
        if (existingHR) {
            return res.status(400).json({ success: false, message: "HR with this email already exists" })
        }

        // Which org EMPLOYS them — defaults to the HR's own org, but an HR who manages the
        // whole group is usually on a child company's payroll (and that child is where the
        // dept/designation masters live). Clamped to the HR's own subtree, same rule
        // HandleCreateOrgOwner already applies, so this can't plant an employee elsewhere.
        let employeeOrg = organization
        if (createEmployeeProfile && employeeOrganizationID && employeeOrganizationID.toString() !== organizationID.toString()) {
            const descendants = await fetchDescendantOrganizationIds(organizationID)
            if (!descendants.map(String).includes(employeeOrganizationID.toString())) {
                return res.status(403).json({ success: false, message: "The employee's organization must be the HR's own organization or one of its child companies" })
            }
            employeeOrg = await Organization.findById(employeeOrganizationID)
            if (!employeeOrg) {
                return res.status(404).json({ success: false, message: "Employee organization not found" })
            }
        }

        const hashedpassword = await bcrypt.hash(password, 10)
        const verificationcode = GenerateVerificationToken(6)
        const verificationExpires = Date.now() + 5 * 60 * 1000

        const newHR = await HumanResources.create({
            firstname,
            lastname,
            email,
            password: hashedpassword,
            contactnumber,
            role: role || "HR",
            organizationID: organization._id,
            verificationtoken: verificationcode,
            verificationtokenexpires: verificationExpires,
            // Was hardcoded "Admin"/req.AdminId — silently left createdById unset whenever an
            // HR-Admin (req.HRid, not req.AdminId) hit this route ("/hr/create" allows both, per
            // Admin.route.js). createdByType is an enum-constrained refPath discriminator
            // (models/HR.model.js: enum ["Admin","HumanResources"]) — this branch matches the
            // caller's ACTUAL collection so "Created By" populates correctly either way, same
            // fix already applied to the linked-Employee's own createdByType below.
            createdByType: req.AdminId ? "Admin" : "HumanResources",
            createdById: req.AdminId || req.HRid
        })

        logAction(req, "CREATE", "HumanResources", newHR._id, "HumanResources", null, newHR.toObject(), `New HR User Created by Admin: ${newHR.firstname} ${newHR.lastname}`);

        organization.HRs.push(newHR._id)

        let newEmployee = null;
        if (createEmployeeProfile) {
            // Shared with HandleCreateEmployeeForHR/HandleLinkOwnerEmployee (Admin.controller.js)
            // — same duplicate/seat-limit checks, empCode generation and field mapping, so the
            // three entry points can't silently drift apart. employeeOrg was already resolved
            // (and clamped to the HR's own subtree) above, so employeeOrganizationID is omitted
            // here — the helper's own resolution step is a no-op and it uses employeeOrg as-is.
            const r = await createAndLinkEmployeeForHR(req, {
                hr: newHR,
                baseOrg: employeeOrg,
                employeeOrganizationID: undefined,
                body: { ...req.body, verificationtoken: verificationcode, verificationtokenexpires: verificationExpires },
            })
            if (!r.ok) {
                await HumanResources.findByIdAndDelete(newHR._id);
                return res.status(r.status).json({
                    success: false,
                    message: `${r.message} HR creation aborted.`,
                    ...(r.code ? { code: r.code } : {}),
                    ...(r.limit !== undefined ? { limit: r.limit, current: r.current, available: r.available } : {}),
                })
            }
            newEmployee = r.employee
        }

        await organization.save()

        const VerificationEmailStatus = await SendVerificationEmail(email, verificationcode)

        // PII_SECURITY_HARDENING_PLAN.md Workstream A Phase 2 — newEmployee is a brand new
        // person's record, never the caller's own.
        const maskingContext = await resolveMaskingContext(req)
        const employee = maskResponseData(newEmployee, resolveMaskedFieldsForEmployee(maskingContext, newEmployee))

        return res.status(201).json({
            success: true,
            message: newEmployee ? "HR and Employee Profile Created Successfully" : "HR Created Successfully",
            data: { hr: newHR, employee },
            VerificationEmailStatus: VerificationEmailStatus
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Phase 2 of the HR<->Employee link (see memory project_hr_employee_link) — retrofits
// linkedEmployeeID/linkedHRID onto a pair that already existed before the link fields did.
// Deliberately no bulk migration: an admin links the specific people who need it, whenever
// they notice the need, instead of a forced pass over every existing HR/Employee.
export const HandleLinkHREmployee = async (req, res) => {
    try {
        // syncPassword: 'hr' | 'employee' | undefined — see the password block below.
        const { hrID, employeeID, syncPassword } = req.body
        if (!hrID || !employeeID) {
            return res.status(400).json({ success: false, message: "hrID and employeeID are required" })
        }
        if (syncPassword && !['hr', 'employee'].includes(syncPassword)) {
            return res.status(400).json({ success: false, message: "syncPassword must be 'hr' or 'employee'" })
        }

        const hr = await HumanResources.findById(hrID)
        if (!hr) return res.status(404).json({ success: false, message: "HR not found" })

        const employee = await Employee.findById(employeeID)
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" })

        // Tenant isolation: an in-tenant HR-Admin may only link records within their own
        // scope (own org + descendants + any explicit multi-org grant); the DigitalBrandAI Admin
        // bypasses this by design, same as every other guardOrgScope call in this file.
        if (!(await guardOrgScope(req, res, hr.organizationID))) return
        if (!(await guardOrgScope(req, res, employee.organizationID))) return

        if (hr.linkedEmployeeID && hr.linkedEmployeeID.toString() !== employeeID.toString()) {
            return res.status(400).json({ success: false, message: "This HR is already linked to a different Employee. Unlink first." })
        }
        if (employee.linkedHRID && employee.linkedHRID.toString() !== hrID.toString()) {
            return res.status(400).json({ success: false, message: "This Employee is already linked to a different HR. Unlink first." })
        }

        hr.linkedEmployeeID = employee._id
        employee.linkedHRID = hr._id

        // ── Password parity ──────────────────────────────────────────────────────────
        // Linking is a bookkeeping change; it does NOT by itself give the person one
        // login. UnifiedAuth derives `availableRoles` by trying ONE identifier+password
        // against each collection, so the HR and Employee records must share a password
        // hash or the role-switcher silently won't offer the second surface.
        //
        // The create-flows copy the hash automatically, so pairs born together are fine.
        // Two INDEPENDENTLY-created records (exactly what this retrofit endpoint links)
        // will usually differ.
        //
        // Deliberately NOT auto-synced: silently overwriting someone's password is a
        // credential change they never consented to and can't see. Instead we report the
        // mismatch and require an explicit `syncPassword` naming which side wins — the
        // same shape as scripts/linkOwnerEmployeeAccounts.js's `--source=hr|employee`.
        const passwordInSync = hr.password === employee.password
        let passwordSynced = false
        if (!passwordInSync && syncPassword) {
            if (syncPassword === 'hr') employee.password = hr.password
            else hr.password = employee.password
            passwordSynced = true
        }

        await Promise.all([hr.save(), employee.save()])

        logAction(req, "UPDATE", "HumanResources", hr._id, "HumanResources", null, { linkedEmployeeID: employee._id },
            `Linked HR ${hr.firstname} ${hr.lastname} to Employee ${employee.firstname} ${employee.lastname} (${employee.empCode || employee._id})`)
        logAction(req, "UPDATE", "Employee", employee._id, "Employee", null, { linkedHRID: hr._id },
            `Employee ${employee.firstname} ${employee.lastname} linked to HR login ${hr.firstname} ${hr.lastname}`)
        if (passwordSynced) {
            // Credential changes are always audited, naming the direction explicitly.
            logAction(req, "UPDATE", "Authentication", hr._id, "HumanResources", null, { passwordSyncedFrom: syncPassword },
                `Password synced (${syncPassword} → other) so one login opens both surfaces for ${hr.email}`)
        }

        return res.status(200).json({
            success: true,
            message: "Linked successfully",
            // The UI uses these to warn that linking alone did not produce one login.
            passwordInSync: passwordInSync || passwordSynced,
            passwordSynced,
            data: { hr, employee },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Reverses HandleLinkHREmployee. Clears both sides even if only one still points at the
// other (defensive — a link should never be able to get stuck half-broken).
export const HandleUnlinkHREmployee = async (req, res) => {
    try {
        const { hrID } = req.body
        if (!hrID) return res.status(400).json({ success: false, message: "hrID is required" })

        const hr = await HumanResources.findById(hrID)
        if (!hr) return res.status(404).json({ success: false, message: "HR not found" })
        if (!(await guardOrgScope(req, res, hr.organizationID))) return

        if (!hr.linkedEmployeeID) {
            return res.status(400).json({ success: false, message: "This HR is not linked to any Employee" })
        }

        const linkedEmployeeID = hr.linkedEmployeeID
        hr.linkedEmployeeID = null
        await hr.save()

        await Employee.updateOne({ _id: linkedEmployeeID, linkedHRID: hrID }, { $set: { linkedHRID: null } })

        logAction(req, "UPDATE", "HumanResources", hr._id, "HumanResources", null, { linkedEmployeeID: null },
            `Unlinked HR ${hr.firstname} ${hr.lastname} from their Employee profile`)
        logAction(req, "UPDATE", "Employee", linkedEmployeeID, "Employee", null, { linkedHRID: null },
            `Employee unlinked from HR login ${hr.firstname} ${hr.lastname}`)

        return res.status(200).json({ success: true, message: "Unlinked successfully", data: { hr } })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Get All HR Users
// Shared by HandleGetAllHR and HandleExportHRUsers so the list and the export can never
// silently diverge on which HR rows they see (project_api_architecture "one query-builder,
// two consumers" convention).
const buildHRScopeQuery = async (req) => {
    const { organizationID } = req.query

    let targetOrgID = organizationID;
    // If HR user, force their organization
    if (req.HRid && req.ORGID) {
        targetOrgID = req.ORGID;
    }

    let query = {}
    if (targetOrgID) {
        const [descendantIds, ancestorIds] = await Promise.all([
            fetchDescendantOrganizationIds(targetOrgID),
            fetchAncestorOrganizationIds(targetOrgID),
        ]);
        const orgSet = new Set([targetOrgID.toString(), ...descendantIds.map(String), ...ancestorIds.map(String)]);
        // A scoped caller must also see HR users of any explicitly granted sibling company
        // — no tree walk from their own org reaches those (docs/ORG_SCOPE.md).
        if (req.HRid && req.ORGID) {
            for (const id of await resolveScopedOrgIds(req)) orgSet.add(id);
        }
        query.organizationID = { $in: [...orgSet] };
    }
    return query
}

export const HandleGetAllHR = async (req, res) => {
    try {
        const query = await buildHRScopeQuery(req)

        const HRs = await HumanResources.find(query)
            .populate("organizationID", "name OrganizationURL OrganizationMail")
            .populate("department", "name")
            .populate("createdById", "firstname lastname email")
            .populate("linkedEmployeeID", "firstname lastname empCode organizationID")
            .select("-password -verificationtoken -resetpasswordtoken")
            .sort({ createdAt: -1 })

        const hrIds = HRs.map(h => h._id)
        const assignments = await PermissionAssignment.find({
            user: { $in: hrIds }, userModel: "HumanResources", isActive: true
        }).populate("roles", "name")
        const permMap = {}
        const scopeMap = {}
        for (const a of assignments) {
            permMap[a.user.toString()] = (a.roles || []).map(r => r.name).filter(Boolean)
            scopeMap[a.user.toString()] = (a.scopeOrganizationIDs || []).map(String)
        }

        // Resolve granted-org NAMES so the list can show a multi-org grant instead of leaving
        // it invisible (docs/ORG_SCOPE.md). One extra query for the whole page, not per row.
        const allScopeIds = [...new Set(Object.values(scopeMap).flat())]
        const scopeOrgNameById = new Map(
            allScopeIds.length
                ? (await Organization.find({ _id: { $in: allScopeIds } }).select("name").lean())
                    .map(o => [o._id.toString(), o.name])
                : []
        )

        const data = HRs.map(h => ({
            ...h.toObject(),
            permissionRoles: permMap[h._id.toString()] || [],
            scopeOrganizationNames: (scopeMap[h._id.toString()] || [])
                .map(id => scopeOrgNameById.get(id))
                .filter(Boolean)
        }))

        return res.status(200).json({ success: true, data })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// Server-side twin of HRUsersPage.jsx's client export — authoritative (re-queries the DB with
// the same org-scope rules as HandleGetAllHR above) rather than limited to whatever the page
// happened to have loaded. See Docs/EXCEL_EXPORT_HOW_IT_WORKS.md.
export const HandleExportHRUsers = async (req, res) => {
    try {
        const { organizationID } = req.query
        const query = await buildHRScopeQuery(req)

        const HRs = await HumanResources.find(query)
            .populate("organizationID", "name")
            .populate("createdById", "firstname lastname")
            .select("-password -verificationtoken -resetpasswordtoken")
            .lean()

        if (!HRs.length) {
            return res.status(404).json({ success: false, message: "There are no HR users to export" })
        }

        const hrIds = HRs.map(h => h._id)
        const assignments = await PermissionAssignment.find({
            user: { $in: hrIds }, userModel: "HumanResources", isActive: true
        }).populate("roles", "name")
        const permMap = {}
        for (const a of assignments) {
            permMap[a.user.toString()] = (a.roles || []).map(r => r.name).filter(Boolean)
        }
        const hrRows = HRs.map(h => ({ ...h, permissionRoles: permMap[h._id.toString()] || [] }))

        // Requested org's name wins, looked up directly — a requested org can have zero DIRECT
        // rows (every match belongs to a descendant), which would otherwise fall through to
        // whichever row happens to sort first and put the wrong org's name in the filename.
        let orgName = "All Organizations";
        if (organizationID && organizationID !== "all") {
            orgName = (await Organization.findById(organizationID).select("name").lean())?.name || "Organization";
        } else if (req.ORGID && req.ORGID !== "all") {
            orgName = (await Organization.findById(req.ORGID).select("name").lean())?.name || "Organization";
        }

        // A bulk HR-user download (role/permissions/contact) is at least as worth auditing as a
        // single Update — same shape as HandleExportEmployees' own export log.
        logAction(req, "READ", "HumanResources", null, "HumanResources",
            { organizationID: (organizationID && organizationID !== "all") ? organizationID : null },
            { organizationID: (organizationID && organizationID !== "all") ? organizationID : null, exportedCount: hrRows.length },
            `Exported HR Users — ${orgName} (${hrRows.length} records)`)

        const workbook = buildHRUsersWorkbook({ hrs: hrRows, orgName })
        const fileName = `HR_Users_Export_${orgName.replace(/\s+/g, '_')}_${new Date().toLocaleDateString('en-GB').replace(/\//g, '-')}.xlsx`

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`)
        await workbook.xlsx.write(res)
        return res.end()
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Mark HR as Verified (admin override — skips email flow)
export const HandleVerifyHR = async (req, res) => {
    try {
        const { id } = req.params
        const hr = await HumanResources.findByIdAndUpdate(
            id,
            { isverified: true, verificationtoken: null },
            { new: true }
        ).select("-password -verificationtoken -resetpasswordtoken")
        if (!hr) return res.status(404).json({ success: false, message: "HR user not found" })
        logAction(req, "UPDATE", "HumanResources", id, "HumanResources", { isverified: false }, { isverified: true }, `HR ${hr.email} manually verified`)
        return res.status(200).json({ success: true, message: "HR user verified successfully", data: hr })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// Update HR User — Admin-privileged variant (can set status/org/permissionRoleIds; the
// self-service HandleUpdateHR above strips those). Renamed from Admin.controller.js's
// HandleUpdateHR during Phase 4 of ADMIN_CONTROLLER_MODULARIZATION_PLAN.md to avoid colliding
// with this file's own self-service HandleUpdateHR — zero logic change, name only.
export const HandleUpdateHRByAdmin = async (req, res) => {
    try {
        const { hrID, firstname, lastname, email, contactnumber, organizationID, role, permissionRoleIds, status } = req.body

        if (!hrID) {
            return res.status(400).json({ success: false, message: "HR ID is required" })
        }

        const hr = await HumanResources.findById(hrID)
        if (!hr) {
            return res.status(404).json({ success: false, message: "HR not found" })
        }
        // Was missing entirely — an out-of-scope HR-Admin could retarget ANY HR's org, grant
        // them RBAC roles via permissionRoleIds, or change their identity fields. Checked
        // against the HR's CURRENT org before any reassignment below.
        if (!(await guardOrgScope(req, res, hr.organizationID))) return

        const oldHR = hr.toObject();

        // Check if email is being changed and if it already exists
        if (email && email !== hr.email) {
            const existingHR = await HumanResources.findOne({ email: email })
            if (existingHR) {
                return res.status(400).json({ success: false, message: "HR with this email already exists" })
            }
        }

        // Update fields
        if (firstname) hr.firstname = firstname
        if (lastname) hr.lastname = lastname
        if (email) hr.email = email
        if (contactnumber) hr.contactnumber = contactnumber
        if (role) hr.role = role
        if (status) hr.status = status

        // Handle organization change
        if (organizationID !== undefined) {
            if (organizationID === null || organizationID === "") {
                // Unlink from organization
                if (hr.organizationID) {
                    const oldOrg = await Organization.findById(hr.organizationID)
                    if (oldOrg) {
                        oldOrg.HRs = oldOrg.HRs.filter(id => id.toString() !== hrID)
                        await oldOrg.save()
                    }
                }
                hr.organizationID = null
            } else {
                // Link to new organization
                const organization = await Organization.findById(organizationID)
                if (!organization) {
                    return res.status(404).json({ success: false, message: "Organization not found" })
                }

                // Remove from old organization
                if (hr.organizationID && hr.organizationID.toString() !== organizationID) {
                    const oldOrg = await Organization.findById(hr.organizationID)
                    if (oldOrg) {
                        oldOrg.HRs = oldOrg.HRs.filter(id => id.toString() !== hrID)
                        await oldOrg.save()
                    }
                }

                // Add to new organization
                hr.organizationID = organization._id
                const isAlreadyLinked = organization.HRs.some(id => id.toString() === hrID)
                if (!isAlreadyLinked) {
                    organization.HRs.push(hr._id)
                    await organization.save()
                }
            }
        }

        await hr.save()

        // Phase 3 of the HR<->Employee link — keep the linked Employee's identity fields in
        // sync when this update touched them. No-op when there is no link.
        await syncLinkedEmployeeFromHR(hr, { firstname, lastname, contactnumber })

        // Update PermissionAssignment if permissionRoleIds provided
        if (permissionRoleIds && Array.isArray(permissionRoleIds)) {
            try {
                if (permissionRoleIds.length > 0) {
                    const validRoles = await Role.find({ _id: { $in: permissionRoleIds }, isActive: true }).select('_id permissions').lean()
                    const flattenedPermissions = [...new Set(validRoles.flatMap(r => r.permissions || []))]
                    // Scope the assignment to the HR's org (so e.g. an Owner role actually
                    // reaches this org). Preserve any existing broader scope if already set.
                    const existingAssign = await PermissionAssignment.findOne({ user: hr._id, userModel: 'HumanResources' }).select('scopeOrganizationIDs').lean()
                    const scopeOrganizationIDs = (existingAssign?.scopeOrganizationIDs?.length)
                        ? existingAssign.scopeOrganizationIDs
                        : (hr.organizationID ? [hr.organizationID] : [])
                    await PermissionAssignment.findOneAndUpdate(
                        { user: hr._id, userModel: 'HumanResources' },
                        { $set: { roles: validRoles.map(r => r._id), flattenedPermissions, scopeOrganizationIDs, isActive: true, lastUpdatedBy: req.AdminId, lastUpdatedByModel: 'Admin' } },
                        { upsert: true, new: true }
                    )
                } else {
                    // Empty array = remove all permission roles
                    await PermissionAssignment.findOneAndUpdate(
                        { user: hr._id, userModel: 'HumanResources' },
                        { $set: { roles: [], flattenedPermissions: [], isActive: false } }
                    )
                }
            } catch (permErr) {
                console.error('[PERMISSION-UPDATE-HR]', permErr.message)
            }
        }

        const updatedHR = await HumanResources.findById(hrID)
            .populate("organizationID", "name OrganizationURL OrganizationMail")
            .select("-password -verificationtoken -resetpasswordtoken")

        logAction(req, "UPDATE", "HumanResources", hr._id, "HumanResources", oldHR, updatedHR.toObject(), `HR User Details Updated by Admin: ${updatedHR.firstname} ${updatedHR.lastname}`);

        return res.status(200).json({
            success: true,
            message: "HR Updated Successfully",
            data: updatedHR
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Reset HR Password
export const HandleResetHRPassword = async (req, res) => {
    try {
        const { hrID, newPassword } = req.body

        if (!hrID || !newPassword) {
            return res.status(400).json({ success: false, message: "HR ID and new password are required" })
        }

        if (newPassword.length < 6) {
            return res.status(400).json({ success: false, message: "Password must be at least 6 characters long" })
        }

        const hr = await HumanResources.findById(hrID)
        if (!hr) {
            return res.status(404).json({ success: false, message: "HR user not found" })
        }
        // Was missing entirely — an out-of-scope HR-Admin could reset ANY HR's password in
        // ANY tenant, full account takeover.
        if (!(await guardOrgScope(req, res, hr.organizationID))) return

        // Hash the new password
        const saltRounds = 10
        const hashedPassword = await bcrypt.hash(newPassword, saltRounds)

        // Update password
        hr.password = hashedPassword
        await hr.save()

        logAction(req, "RESET_PASSWORD", "HumanResources", hr._id, "HumanResources", { organizationID: hr.organizationID }, { organizationID: hr.organizationID }, `HR Password Reset by Admin: ${hr.firstname} ${hr.lastname}`);

        return res.status(200).json({ success: true, message: "HR password reset successfully" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}
