import mongoose from "mongoose";
import bcrypt from 'bcrypt'
import { Organization } from "../models/Organization.model.js"
import { HumanResources } from "../models/HR.model.js"
import { Employee } from "../models/Employee.model.js"
import { PermissionAssignment } from "../models/PermissionAssignment.model.js"
import { Role } from "../models/Role.model.js"
import { checkEmployeeDuplicates, buildEmployeeDoc, normalizeExtendedProfile } from "../utils/employeeFactory.js"
import { generateEmployeeCode } from "../utils/empCodeGenerator.js"
import { fetchDescendantOrganizationIds } from "../utils/hierarchy.js"
import { guardOrgScope, resolveListOrgIds } from "../utils/orgScopeGuard.js"
import { assignOwnerRole, findOwnerRole } from "../utils/ownerAssignment.js"
import { getModel } from "../utils/modelRegistry.js"
import { logAction } from "../utils/logger.js"
import { GenerateVerificationToken } from "../utils/generateverificationtoken.js"
import { SendVerificationEmail } from "../mailtrap/emails.js"
import { resolveMaskingContext, resolveMaskedFieldsForEmployee, maskResponseData, recalculateFlattenedPermissions } from "../utils/authUtils.js"
import { checkEmployeeLimit } from "./Admin.controller.js"

// Create an Owner account for a SHARED-DB organization.
// The shared-DB parallel of the dedicated-tenant owner bootstrap: creates the HR login
// (email + password) and grants the seeded "Owner" super-role scoped to THIS org — so a
// newly-created shared org gets its owner in one step, without hand-picking permission roles.
export const HandleCreateOrgOwner = async (req, res) => {
    try {
        const { organizationID, firstname, lastname, email, password, contactnumber, role, createEmployeeProfile, employeeRole, department, designation, aadharNumber, joiningDate, employeeOrganizationID } = req.body

        if (!organizationID || !firstname || !email || !password) {
            return res.status(400).json({ success: false, message: "Organization, first name, email and password are required" })
        }
        if (password.length < 6) {
            return res.status(400).json({ success: false, message: "Password must be at least 6 characters" })
        }
        // A linked Employee record must clear the SAME bar as one created from the Employees
        // page — see the matching block in HandleCreateHR for why these three are mandatory.
        if (createEmployeeProfile) {
            if (!contactnumber) return res.status(400).json({ success: false, message: "Contact number is required to also create an Employee profile for the Owner" })
            if (!department) return res.status(400).json({ success: false, message: "Department is required to also create an Employee profile for the Owner" })
            if (!designation) return res.status(400).json({ success: false, message: "Designation is required to also create an Employee profile for the Owner" })
            if (!aadharNumber) return res.status(400).json({ success: false, message: "Aadhaar number is required to also create an Employee profile for the Owner" })
        }

        const organization = await Organization.findById(organizationID)
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" })
        }

        const existingHR = await HumanResources.findOne({ email })
        if (existingHR) {
            return res.status(400).json({ success: false, message: "A user with this email already exists" })
        }

        // Which org EMPLOYS them — defaults to the org they own, but a group owner is usually
        // on a child company's payroll (and that child is where the dept/designation masters
        // live). Clamped to the owned subtree so this can't plant an employee elsewhere.
        let employeeOrg = organization
        if (createEmployeeProfile && employeeOrganizationID && employeeOrganizationID.toString() !== organizationID.toString()) {
            const descendants = await fetchDescendantOrganizationIds(organizationID)
            if (!descendants.map(String).includes(employeeOrganizationID.toString())) {
                return res.status(403).json({ success: false, message: "The employee's organization must be the owned organization or one of its child companies" })
            }
            employeeOrg = await Organization.findById(employeeOrganizationID)
            if (!employeeOrg) {
                return res.status(404).json({ success: false, message: "Employee organization not found" })
            }
        }

        let limitCheck = null
        if (createEmployeeProfile) {
            // Active-uniqueness (email / contact / aadhar) — same shared check the normal
            // employee-create path uses. Runs BEFORE the HR row is written so nothing needs
            // rolling back in the common "this person already exists" case.
            const dupe = await checkEmployeeDuplicates({ email, contactnumber, aadharNumber }, { requireAadharLength: true })
            if (!dupe.ok) {
                return res.status(400).json({ success: false, message: `${dupe.message} Owner creation aborted.` })
            }
            // maxEmployees seat limit check — counted against the org that EMPLOYS them
            limitCheck = await checkEmployeeLimit(employeeOrg._id, 1)
            if (!limitCheck.allowed) {
                return res.status(400).json({
                    success: false,
                    code: 'SEAT_LIMIT_EXCEEDED',
                    message: `Employee seat limit reached. Your plan allows ${limitCheck.limit} active employee(s). Currently ${limitCheck.current} active. Contact your DigitalBrandAI administrator to increase the limit.`,
                    limit: limitCheck.limit,
                    current: limitCheck.current,
                    available: limitCheck.available
                })
            }
        }

        const hashedpassword = await bcrypt.hash(password, 10)
        const verificationcode = GenerateVerificationToken(6)

        const newHR = await HumanResources.create({
            firstname,
            lastname: lastname || "",
            email,
            password: hashedpassword,
            contactnumber: contactnumber || "",
            role: role || "Admin",              // legacy HR base role (HR-Admin rights); Owner power comes from the RBAC assignment below
            organizationID: organization._id,
            verificationtoken: verificationcode,
            verificationtokenexpires: Date.now() + 5 * 60 * 1000,
            createdByType: "Admin",
            createdById: req.AdminId
        })

        organization.HRs.push(newHR._id)

        // Optionally also create a linked Employee record (same email) so the Owner can
        // log in as an Employee too (marks own attendance, appears in payroll/org chart).
        // Mirrors HandleCreateHR's "Create Associated Employee Profile?" flow. The Owner
        // super-role (assignOwnerRole below) stays scoped to the HumanResources doc only —
        // this Employee doc is an ordinary employee-portal login, no elevated permissions.
        let newEmployee = null
        if (createEmployeeProfile) {
            const newEmpCode = await generateEmployeeCode(employeeOrg._id, { departmentId: department, designationId: designation })

            const employeeData = buildEmployeeDoc(
                {
                    firstname,
                    lastname: lastname || "",
                    email,
                    contactnumber,
                    aadharNumber,
                    organizationID: employeeOrg._id,
                    joiningDate: joiningDate || null,
                    ...normalizeExtendedProfile(req.body),
                },
                { department, designation, jobGrade: null },
                {
                    passwordHash: hashedpassword,
                    role: ["Employee", "Manager"].includes(employeeRole) ? employeeRole : "Employee",
                    empCode: newEmpCode,
                    verificationtoken: verificationcode,
                    verificationtokenexpires: Date.now() + 5 * 60 * 1000,
                    createdByType: "Admin",
                    createdById: req.AdminId,
                }
            )
            // Roll the Owner's HR row back if the Employee insert fails — otherwise the caller
            // sees an error but is left with a half-created Owner that blocks retrying.
            try {
                // linkedHRID/linkedEmployeeID are optional cross-references (added 2026-08-11,
                // null on every pre-existing record) — nothing else reads them, so this cannot
                // change behaviour for any account created before this field existed.
                newEmployee = await Employee.create({ ...employeeData, linkedHRID: newHR._id })
            } catch (empError) {
                await HumanResources.findByIdAndDelete(newHR._id)
                return res.status(400).json({ success: false, message: `Employee profile could not be created: ${empError.message}. Owner creation aborted.` })
            }
            newHR.linkedEmployeeID = newEmployee._id
            await newHR.save()
            // Belongs to the employing company's roster, which may be a child of the owned org.
            employeeOrg.employees.push(newEmployee._id)
            if (employeeOrg._id.toString() !== organization._id.toString()) await employeeOrg.save()
            logAction(req, "CREATE", "Employee", newEmployee._id, "Employee", null, newEmployee.toObject(), `New Employee Created alongside Owner (employed by ${employeeOrg.name}): ${newEmployee.firstname} ${newEmployee.lastname}`)
        }

        await organization.save()

        // Grant the Owner super-role scoped to THIS org.
        await assignOwnerRole({
            userId: newHR._id,
            userModel: 'HumanResources',
            orgIds: [organization._id],
            actor: { id: req.AdminId, model: 'Admin' },
        })

        logAction(req, "CREATE", "HumanResources", newHR._id, "HumanResources", null, newHR.toObject(), `Owner account created for ${organization.name}: ${newHR.firstname} ${newHR.lastname}`)

        const VerificationEmailStatus = await SendVerificationEmail(email, verificationcode)

        // PII_SECURITY_HARDENING_PLAN.md Workstream A Phase 2 — newEmployee is a brand new
        // person's record, never the caller's own. Route sits behind VerifyAdminToken, but that
        // gates WHICH orgs an Admin-tier account can reach, not what fields they see once there
        // — see the comment on HandleUpdateEmployee's response above for why this must still run
        // rather than assume "Admin" is exempt.
        const maskingContext = await resolveMaskingContext(req)
        const employee = maskResponseData(newEmployee, resolveMaskedFieldsForEmployee(maskingContext, newEmployee))

        return res.status(201).json({
            success: true,
            message: newEmployee ? "Owner and Employee Profile Created Successfully" : "Owner Account Created Successfully",
            data: { hr: newHR, employee },
            VerificationEmailStatus
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Shared by HandleGetOrgOwners and HandleGetAllOwners below: turns a resolved list of
// Owner-role PermissionAssignment docs into the enriched rows the Owners screen renders
// (name/email/contact, which org(s) they're scoped to, which logins they can sign in with).
// One place for this so a login-surface or scope-name change lands once instead of drifting
// between the per-org and all-orgs code paths.
const buildOwnerRowsFromAssignments = async (assignments) => {
    // Resolve the names of every org each owner covers, so the UI can show WHY someone
    // is listed (and make a mis-scoped assignment obvious at a glance).
    const allScopeIds = [...new Set(assignments.flatMap(a => (a.scopeOrganizationIDs || []).map(String)))]
    const scopeOrgDocs = allScopeIds.length
        ? await Organization.find({ _id: { $in: allScopeIds } }).select("name").lean()
        : []
    const orgNameById = new Map(scopeOrgDocs.map(o => [o._id.toString(), o.name]))

    // Group ids per collection so each is one query rather than one per assignment.
    const byModel = new Map()
    const metaByUser = new Map()
    for (const a of assignments) {
        if (!a.user) continue
        const m = a.userModel || "HumanResources"
        if (!byModel.has(m)) byModel.set(m, [])
        byModel.get(m).push(a.user)
        const ids = (a.scopeOrganizationIDs || []).map(String)
        metaByUser.set(a.user.toString(), {
            scope: ids.length === 0 ? "global" : "org",
            scopedOrganizations: ids.map(id => ({ _id: id, name: orgNameById.get(id) || "Unknown org" })),
        })
    }

    const out = []
    const seen = new Set()
    for (const [modelName, ids] of byModel) {
        let Model
        try {
            Model = getModel(modelName)   // resolves on the ACTIVE tenant connection
        } catch {
            continue
        }
        const docs = await Model.find({ _id: { $in: ids } })
            .select("firstname lastname contactnumber email")
            .lean()
        for (const d of docs) {
            const key = d._id.toString()
            if (seen.has(key)) continue
            seen.add(key)
            const meta = metaByUser.get(key) || { scope: "org", scopedOrganizations: [] }
            out.push({
                _id: d._id,
                name: [d.firstname, d.lastname].filter(Boolean).join(" ") || "Owner",
                email: d.email || "",
                contactnumber: d.contactnumber || "",
                userModel: modelName,
                scope: meta.scope,
                scopedOrganizations: meta.scopedOrganizations,
            })
        }
    }

    // Which login surfaces each owner actually has.
    //
    // `availableRoles` on the unified login response is NOT stored anywhere — UnifiedAuth
    // derives it by trying the same identifier+password against the Admin, HR and Employee
    // collections. So an owner can only switch to "Employee" if an Employee record exists
    // on the same email AND carries the same password hash. Report both facts, because a
    // record that exists with a different password looks assigned but silently won't show
    // up in availableRoles at login.
    const emails = out.map(o => o.email).filter(Boolean)
    if (emails.length) {
        const [hrDocs, empDocs] = await Promise.all([
            HumanResources.find({ email: { $in: emails } }).select("email password linkedEmployeeID").lean(),
            Employee.find({ email: { $in: emails } }).select("email password role status").lean(),
        ])
        const hrByEmail = new Map(hrDocs.map(d => [d.email.toLowerCase(), d]))
        const empByEmail = new Map(empDocs.map(d => [d.email.toLowerCase(), d]))

        // An explicit link (2026-08-11 Phase 2 retrofit, project_hr_employee_link) is
        // authoritative over the email-match heuristic below — it can point at an Employee
        // record under a DIFFERENT email, which the email map above would miss entirely.
        const linkedIds = [...new Set(hrDocs.map(d => d.linkedEmployeeID).filter(Boolean).map(String))]
        const empById = linkedIds.length
            ? new Map((await Employee.find({ _id: { $in: linkedIds } }).select("email password role status").lean())
                .map(d => [d._id.toString(), d]))
            : new Map()

        for (const o of out) {
            const key = (o.email || "").toLowerCase()
            const hr = hrByEmail.get(key)
            const emp = (hr?.linkedEmployeeID && empById.get(hr.linkedEmployeeID.toString())) || empByEmail.get(key)
            const loginRoles = []
            if (hr) loginRoles.push("HR")
            if (emp) loginRoles.push(emp.role === "Manager" ? "Manager" : "Employee")

            o.loginRoles = loginRoles
            o.hasEmployeeProfile = !!emp
            o.employeeStatus = emp?.status || null
            // Both records exist but different hashes → one password won't open both, so
            // login reports only the surface whose password was typed.
            o.passwordInSync = !!(hr && emp) ? hr.password === emp.password : null
        }
    }

    // Org-specific owners first — they're the ones this screen is actually about.
    out.sort((a, b) => (a.scope === b.scope ? 0 : a.scope === "org" ? -1 : 1))
    return out
}

// List every user holding the Owner role over an organization, so the org edit screen can
// show who already owns it before offering to add another. Covers Owners minted by ANY path
// (org-create form, "Make this User Owner" on HR create/update) and from ANY collection.
//
// Unlike findOwnersForOrg (which flattens everything for notification fan-out), this tags each
// owner with HOW they own the org, because the two are very different things to a human:
//   scope 'org'    — assignment explicitly lists THIS org. "The owner of this company."
//   scope 'global' — assignment has an EMPTY scopeOrganizationIDs, which assignOwnerRole treats
//                    as group-wide, so they own EVERY org. Showing these unlabelled makes an
//                    org look like it has owners nobody created for it.
export const HandleGetOrgOwners = async (req, res) => {
    try {
        const { organizationID } = req.params
        // includeGlobal=0 → ONLY owners whose assignment explicitly names this org. The Owners
        // screen uses this so "who owns BiggPocket" answers with the person actually appointed
        // to it, not every group-wide owner in the system.
        const includeGlobal = !["0", "false", "no"].includes(String(req.query.includeGlobal ?? "1").toLowerCase())

        if (!organizationID) {
            return res.status(400).json({ success: false, message: "Organization is required" })
        }

        const organization = await Organization.findById(organizationID).select("name")
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" })
        }

        const ownerRole = await findOwnerRole()
        if (!ownerRole) return res.status(200).json({ success: true, data: [] })

        const orgId = new mongoose.Types.ObjectId(organizationID.toString())
        const scopeMatch = includeGlobal
            ? { $or: [{ scopeOrganizationIDs: orgId }, { scopeOrganizationIDs: { $size: 0 } }] }
            : { scopeOrganizationIDs: orgId }
        const assignments = await PermissionAssignment.find({
            roles: ownerRole._id,
            isActive: true,
            ...scopeMatch,
        }).select("user userModel scopeOrganizationIDs").lean()

        const out = await buildOwnerRowsFromAssignments(assignments)
        return res.status(200).json({ success: true, data: out })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Backs the Owners screen's "All Organizations" aggregate view with ONE request instead of
// the frontend firing GET_ORG_OWNERS once per org — each of those repeats the same
// findOwnerRole()/scope-name/login-sync lookups, so N orgs meant N round trips of that whole
// chain. Here the PermissionAssignment fetch itself is widened to every org the caller may
// see (or, for a platform Admin, no filter at all) and buildOwnerRowsFromAssignments runs
// exactly once over the combined set.
//
// Scoping mirrors every other "list across my orgs" endpoint (resolveListOrgIds): a
// non-Admin caller only ever gets owners scoped inside their own org tree + explicit grants
// — a truly global/platform-wide Owner grant is an Admin-only concept and is never included
// for them, same as includeGlobal already excludes it on the single-org endpoint above.
export const HandleGetAllOwners = async (req, res) => {
    try {
        const ownerRole = await findOwnerRole()
        if (!ownerRole) return res.status(200).json({ success: true, data: [] })

        const allowedOrgIds = await resolveListOrgIds(req, null)
        if (Array.isArray(allowedOrgIds) && allowedOrgIds.length === 0) {
            return res.status(200).json({ success: true, data: [] })
        }

        const assignmentMatch = { roles: ownerRole._id, isActive: true }
        if (Array.isArray(allowedOrgIds)) {
            assignmentMatch.scopeOrganizationIDs = { $in: allowedOrgIds.map(id => new mongoose.Types.ObjectId(id)) }
        }
        const assignments = await PermissionAssignment.find(assignmentMatch)
            .select("user userModel scopeOrganizationIDs").lean()

        const out = await buildOwnerRowsFromAssignments(assignments)
        return res.status(200).json({ success: true, data: out })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Give an existing HR-based Owner an Employee profile, so they can also use the employee
// surface (own attendance, payslips, org chart) and appear in payroll.
//
// The password hash is COPIED from the HR record rather than asked for again. That is the
// whole point: UnifiedAuth derives `availableRoles` by trying one password against every
// collection, so a fresh password here would mean the Owner could reach only one surface per
// login and the role switcher would never offer the other.
/**
 * Shared "create an Employee record for an HR login and link the two" flow.
 *
 * Extracted from HandleLinkOwnerEmployee so the SAME logic serves all three:
 *   • HandleLinkOwnerEmployee   — Owner-gated, reached from the Organization → Owners screen
 *   • HandleCreateEmployeeForHR — any HR inside the caller's org scope (the generalisation)
 *   • HR.controller.js's HandleCreateHR — inline "create HR + Employee together" flow (folded
 *     in during Phase 4 of ADMIN_CONTROLLER_MODULARIZATION_PLAN.md, exported for that import).
 *     That caller's `hr` is a JUST-created, not-yet-committed-elsewhere doc, so it also passes
 *     `body.verificationtoken`/`verificationtokenexpires` (optional for the other two callers,
 *     who don't set either — the Employee stays unverified via that flow, same as before).
 *
 * Extracted rather than copied: this carries the password-hash copy that makes one login open
 * both surfaces, the seat-limit check, empCode generation and the duplicate guard. A second
 * hand-written copy is exactly how those silently drift apart.
 *
 * Returns { ok: false, status, message, code?, limit?, current?, available? } for the caller to
 * relay, or { ok: true, employee }.
 */
export const createAndLinkEmployeeForHR = async (req, { hr, baseOrg, employeeOrganizationID, body }) => {
    const { employeeRole, department, designation, aadharNumber, joiningDate,
        attendanceTracking, attendanceExemptionReason, payrollApplicable,
        verificationtoken, verificationtokenexpires } = body

    if (!department) return { ok: false, status: 400, message: "Department is required" }
    if (!designation) return { ok: false, status: 400, message: "Designation is required" }
    if (!aadharNumber) return { ok: false, status: 400, message: "Aadhaar number is required" }
    if (!hr.contactnumber) {
        return { ok: false, status: 400, message: "This user has no contact number — add one before creating their Employee profile" }
    }
    if (hr.linkedEmployeeID) {
        return { ok: false, status: 400, message: "This HR is already linked to an Employee profile" }
    }
    if (await Employee.findOne({ email: hr.email })) {
        return { ok: false, status: 400, message: "An Employee profile already exists for this email" }
    }

    // Which org EMPLOYS them — defaults to baseOrg, may be any descendant of it (a group-level
    // HR is usually on a child company's payroll). Clamped to that subtree so this can never
    // plant an employee into an organization the caller does not control.
    let employeeOrg = baseOrg
    if (employeeOrganizationID && employeeOrganizationID.toString() !== baseOrg._id.toString()) {
        const descendants = await fetchDescendantOrganizationIds(baseOrg._id)
        if (!descendants.map(String).includes(employeeOrganizationID.toString())) {
            return { ok: false, status: 403, message: "The employee's organization must be that organization or one of its child companies" }
        }
        employeeOrg = await Organization.findById(employeeOrganizationID).select("name employees")
        if (!employeeOrg) return { ok: false, status: 404, message: "Employee organization not found" }
    }

    const dupe = await checkEmployeeDuplicates(
        { email: hr.email, contactnumber: hr.contactnumber, aadharNumber },
        { requireAadharLength: true }
    )
    if (!dupe.ok) return { ok: false, status: 400, message: dupe.message }

    const limitCheck = await checkEmployeeLimit(employeeOrg._id, 1)
    if (!limitCheck.allowed) {
        return {
            ok: false, status: 400, code: 'SEAT_LIMIT_EXCEEDED',
            message: `Employee seat limit reached. Your plan allows ${limitCheck.limit} active employee(s). Currently ${limitCheck.current} active.`,
            limit: limitCheck.limit, current: limitCheck.current, available: limitCheck.available,
        }
    }

    const empCode = await generateEmployeeCode(employeeOrg._id, { departmentId: department, designationId: designation })
    const employeeData = buildEmployeeDoc(
        {
            firstname: hr.firstname,
            lastname: hr.lastname || "",
            email: hr.email,
            contactnumber: hr.contactnumber,
            aadharNumber,
            organizationID: employeeOrg._id,
            joiningDate: joiningDate || null,
            ...normalizeExtendedProfile(body),
        },
        { department, designation, jobGrade: null },
        {
            // Copied, NOT re-hashed — one password has to open both surfaces, which is what
            // UnifiedAuth's availableRoles derivation depends on.
            passwordHash: hr.password,
            role: ["Employee", "Manager"].includes(employeeRole) ? employeeRole : "Employee",
            empCode,
            createdByType: req.AdminId ? "Admin" : "HumanResources",
            createdById: req.AdminId || req.HRid,
            ...(verificationtoken ? { verificationtoken, verificationtokenexpires } : {}),
        }
    )
    if (["Default", "Tracked", "Exempt"].includes(attendanceTracking)) {
        employeeData.attendanceTracking = attendanceTracking
        employeeData.attendanceExemptionReason = attendanceTracking === "Exempt" ? (attendanceExemptionReason || "") : ""
    }
    if (typeof payrollApplicable === "boolean") employeeData.payrollApplicable = payrollApplicable

    const newEmployee = await Employee.create({ ...employeeData, linkedHRID: hr._id })
    hr.linkedEmployeeID = newEmployee._id
    await hr.save()
    employeeOrg.employees.push(newEmployee._id)
    await employeeOrg.save()

    logAction(req, "CREATE", "Employee", newEmployee._id, "Employee", null, newEmployee.toObject(),
        `Employee profile created and linked to HR ${hr.firstname} ${hr.lastname || ""} (employed by ${employeeOrg.name})`.trim())

    return { ok: true, employee: newEmployee, employeeOrg }
}

/**
 * Create + link an Employee profile for ANY HR the caller may act on — the generalisation of
 * HandleLinkOwnerEmployee, which only ever worked for Owners. Scope-guarded on the HR's own
 * organization, so an HR-Admin can only do this for HRs inside their own tree/grant.
 */
export const HandleCreateEmployeeForHR = async (req, res) => {
    try {
        const { hrID, employeeOrganizationID } = req.body
        if (!hrID) return res.status(400).json({ success: false, message: "hrID is required" })

        const hr = await HumanResources.findById(hrID)
        if (!hr) return res.status(404).json({ success: false, message: "HR not found" })
        if (!(await guardOrgScope(req, res, hr.organizationID))) return

        const baseOrg = await Organization.findById(hr.organizationID).select("name employees")
        if (!baseOrg) return res.status(404).json({ success: false, message: "That HR has no organization" })

        const r = await createAndLinkEmployeeForHR(req, { hr, baseOrg, employeeOrganizationID, body: req.body })
        if (!r.ok) return res.status(r.status).json({ success: false, message: r.message, ...(r.code ? { code: r.code } : {}) })

        return res.status(200).json({
            success: true,
            message: `${hr.firstname} can now sign in as an Employee too — the same password opens both.`,
            data: { employee: r.employee },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

export const HandleLinkOwnerEmployee = async (req, res) => {
    try {
        const { organizationID } = req.params
        // employeeOrganizationID lets the Employee record sit in a DIFFERENT org from the one
        // they own — the group-owner case: owns "X Group", but is on the payroll of a child
        // company. Deliberately NOT modelled as a deputation: he is not on loan from anywhere,
        // so tagging him "Deputed from …" would be plainly wrong. Ownership and employment are
        // two independent facts, so they live in two independent fields.
        const { userId, employeeRole, department, designation, aadharNumber, joiningDate,
            employeeOrganizationID, attendanceTracking, attendanceExemptionReason, payrollApplicable } = req.body

        if (!userId) {
            return res.status(400).json({ success: false, message: "Owner is required" })
        }
        // Same bar as the Employees page — see HandleCreateHR for why these are mandatory.
        if (!department) return res.status(400).json({ success: false, message: "Department is required" })
        if (!designation) return res.status(400).json({ success: false, message: "Designation is required" })
        if (!aadharNumber) return res.status(400).json({ success: false, message: "Aadhaar number is required" })

        const organization = await Organization.findById(organizationID).select("name employees")
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" })
        }
        // Was relying entirely on the route's authorize('ORG_EDIT') to have already scoped
        // :organizationID — bare authorize() no-ops for any account with no PermissionAssignment
        // row, so an out-of-scope HR-Admin could link an Employee profile into ANY tenant.
        if (!(await guardOrgScope(req, res, organizationID))) return

        const ownerRole = await findOwnerRole()
        if (!ownerRole) {
            return res.status(400).json({ success: false, message: "Owner role is not configured" })
        }

        const orgId = new mongoose.Types.ObjectId(organizationID.toString())
        const assignment = await PermissionAssignment.findOne({
            user: userId,
            roles: ownerRole._id,
            isActive: true,
            $or: [{ scopeOrganizationIDs: orgId }, { scopeOrganizationIDs: { $size: 0 } }],
        }).select("userModel").lean()
        if (!assignment) {
            return res.status(404).json({ success: false, message: "That user is not an Owner of this organization" })
        }
        if ((assignment.userModel || "HumanResources") !== "HumanResources") {
            return res.status(400).json({ success: false, message: "This owner is not an HR-based account, so there is nothing to link an Employee profile to" })
        }

        // Owner authorisation is done above; everything from here (employee org resolution,
        // duplicate + seat-limit checks, empCode, password-hash copy, the link write and the
        // audit log) is the SHARED flow — see createAndLinkEmployeeForHR.
        const hr = await HumanResources.findById(userId)
        if (!hr) {
            return res.status(404).json({ success: false, message: "Owner account not found" })
        }

        const r = await createAndLinkEmployeeForHR(req, {
            hr, baseOrg: organization, employeeOrganizationID, body: req.body,
        })
        if (!r.ok) {
            return res.status(r.status).json({ success: false, message: r.message, ...(r.code ? { code: r.code } : {}) })
        }

        return res.status(200).json({
            success: true,
            message: `${hr.firstname} can now sign in as an Employee too — the same password opens both.`,
            data: { employee: r.employee },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Candidates for "make an existing user an Owner of this org": the org's HR users and active
// employees who don't already own it. Excludes current owners so the picker can't be used to
// re-grant something already granted.
export const HandleGetOwnerCandidates = async (req, res) => {
    try {
        const { organizationID } = req.params
        const organization = await Organization.findById(organizationID).select("name")
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" })
        }

        const orgId = new mongoose.Types.ObjectId(organizationID.toString())

        // Who already owns this org (explicitly or group-wide)? They aren't candidates.
        const ownerRole = await findOwnerRole()
        let existingOwnerIds = new Set()
        let existingOwnerEmails = new Set()
        if (ownerRole) {
            const assigned = await PermissionAssignment.find({
                roles: ownerRole._id,
                isActive: true,
                $or: [{ scopeOrganizationIDs: orgId }, { scopeOrganizationIDs: { $size: 0 } }],
            }).select("user userModel").lean()
            existingOwnerIds = new Set(assigned.map(a => a.user?.toString()).filter(Boolean))

            // Also exclude by EMAIL. "Also create as Employee" gives one person an HR record AND
            // an Employee record with different _ids, so an id-only filter would offer the
            // existing owner back as a candidate under their other account.
            for (const a of assigned) {
                if (!a.user) continue
                try {
                    const doc = await getModel(a.userModel || "HumanResources").findById(a.user).select("email").lean()
                    if (doc?.email) existingOwnerEmails.add(doc.email.toLowerCase())
                } catch { /* model not on this connection — skip */ }
            }
        }

        const [hrs, employees] = await Promise.all([
            HumanResources.find({ organizationID: orgId }).select("firstname lastname email contactnumber").lean(),
            Employee.find({ organizationID: orgId, status: "Active" }).select("firstname lastname email contactnumber empCode").lean(),
        ])

        const shape = (d, userModel) => ({
            _id: d._id,
            userModel,
            name: [d.firstname, d.lastname].filter(Boolean).join(" ") || "(no name)",
            email: d.email || "",
            contactnumber: d.contactnumber || "",
            empCode: d.empCode || "",
        })

        const candidates = [
            ...hrs.map(d => shape(d, "HumanResources")),
            ...employees.map(d => shape(d, "Employee")),
        ].filter(c => !existingOwnerIds.has(c._id.toString())
            && !(c.email && existingOwnerEmails.has(c.email.toLowerCase())))

        return res.status(200).json({ success: true, data: candidates })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Grant the Owner role over THIS org to an already-existing HR/Employee account.
//
// Full access goes through assignOwnerRole (the single place Owner is minted) with merge:true —
// without merging, adding someone to a second org would silently strip the organizations they
// already own and any non-Owner roles they hold. Custom access assigns the picked roles instead.
export const HandleAddExistingOwner = async (req, res) => {
    try {
        const { organizationID } = req.params
        // accessMode 'full'   → the Owner super-role (every permission)
        //            'custom' → only the picked permission roles, so a "part owner" can be
        //                       given view-only or view+edit access without full control.
        // attendanceTracking / payrollApplicable apply only when the promoted account IS an
        // Employee: someone being made an Owner usually stops punching and may stop drawing a
        // salary, and making them fix that on a second screen is how ₹0 payslips get generated.
        const { userId, userModel, accessMode = "full", roleIds = [], attendanceTracking, attendanceExemptionReason, payrollApplicable, weeklyOffEligibility } = req.body

        if (!userId || !userModel) {
            return res.status(400).json({ success: false, message: "User and user type are required" })
        }
        if (!["HumanResources", "Employee", "Admin"].includes(userModel)) {
            return res.status(400).json({ success: false, message: `Unsupported user type: ${userModel}` })
        }
        if (accessMode === "custom" && (!Array.isArray(roleIds) || roleIds.length === 0)) {
            return res.status(400).json({ success: false, message: "Select at least one permission role for custom access" })
        }

        const organization = await Organization.findById(organizationID).select("name")
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" })
        }
        // Was relying entirely on the route's authorize('ORG_EDIT') to have already scoped
        // :organizationID — bare authorize() no-ops for any account with no PermissionAssignment
        // row, so an out-of-scope HR-Admin could grant Owner (every permission) over ANY tenant.
        if (!(await guardOrgScope(req, res, organizationID))) return

        const ownerRole = await findOwnerRole()
        if (!ownerRole) {
            return res.status(400).json({ success: false, message: "Owner role is not seeded in this database" })
        }

        let Model
        try {
            Model = getModel(userModel)
        } catch {
            return res.status(400).json({ success: false, message: `Unsupported user type: ${userModel}` })
        }
        const user = await Model.findById(userId).select("firstname lastname email")
        if (!user) {
            return res.status(404).json({ success: false, message: "User not found" })
        }

        const orgId = new mongoose.Types.ObjectId(organizationID.toString())
        const existing = await PermissionAssignment.findOne({ user: userId, userModel })

        // A group-wide owner (empty scope) already owns every org. Adding this org would
        // NARROW them to just it — never do that silently as a side effect of "add owner".
        if (existing
            && (existing.roles || []).some(r => r.toString() === ownerRole._id.toString())
            && (existing.scopeOrganizationIDs || []).length === 0) {
            return res.status(400).json({
                success: false,
                message: `${user.firstname} is already a group-wide Owner, so they already own this organization.`,
            })
        }

        if (accessMode === "custom") {
            // Custom access deliberately does NOT include the Owner role — that role carries
            // every permission, so mixing it in would make the picked roles meaningless.
            const grantedRoleIds = roleIds.map(String)
            const found = await Role.find({ _id: { $in: grantedRoleIds } }).select("_id").lean()
            if (found.length !== grantedRoleIds.length) {
                return res.status(400).json({ success: false, message: "One or more selected roles no longer exist" })
            }

            const nextRoles = [...new Set([...(existing?.roles || []).map(String), ...grantedRoleIds])]
            const nextScope = [...new Set([...(existing?.scopeOrganizationIDs || []).map(String), orgId.toString()])]
            // Same dependency-aware flattening the Roles & Permissions screen uses, so an
            // "Edit" role automatically carries the "View" it depends on.
            const flattenedPermissions = await recalculateFlattenedPermissions(
                nextRoles,
                existing?.customPermissions || [],
                existing?.deniedPermissions || []
            )

            await PermissionAssignment.findOneAndUpdate(
                { user: userId, userModel },
                {
                    $set: {
                        roles: nextRoles,
                        scopeOrganizationIDs: nextScope,
                        flattenedPermissions,
                        isActive: true,
                        lastUpdatedBy: req.AdminId || req.HRid,
                        lastUpdatedByModel: req.AdminId ? "Admin" : "HumanResources",
                    },
                },
                { upsert: true, new: true }
            )
        } else {
            // Full Owner — the one place Owner is minted, shared with org-create and the
            // dedicated-tenant bootstrap. merge:true so adding this org can't strip the
            // organizations they already own.
            await assignOwnerRole({
                userId,
                userModel,
                orgIds: [orgId],
                actor: { id: req.AdminId || req.HRid, model: req.AdminId ? "Admin" : "HumanResources" },
                merge: true,
            })
        }

        // Apply the attendance/payroll choices to the Employee record itself. Only the fields
        // that were actually sent are touched, so an untouched dialog can't silently reset
        // someone's existing exemption.
        if (userModel === "Employee" && (attendanceTracking !== undefined || payrollApplicable !== undefined || weeklyOffEligibility !== undefined)) {
            const empUpdate = {}
            if (["Default", "Tracked", "Exempt"].includes(attendanceTracking)) {
                empUpdate.attendanceTracking = attendanceTracking
                empUpdate.attendanceExemptionReason = attendanceTracking === "Exempt"
                    ? (attendanceExemptionReason || "")
                    : ""
            }
            if (typeof payrollApplicable === "boolean") empUpdate.payrollApplicable = payrollApplicable
            if (["Default", "Exempt", "Gated"].includes(weeklyOffEligibility)) empUpdate.weeklyOffEligibility = weeklyOffEligibility
            if (Object.keys(empUpdate).length) {
                await Employee.updateOne({ _id: userId }, { $set: empUpdate })
            }
        }

        const accessLabel = accessMode === "custom" ? "custom access" : "Owner role"
        logAction(req, "UPDATE", userModel, user._id, userModel, null, null,
            `${accessLabel} granted over ${organization.name}: ${user.firstname} ${user.lastname || ""}`.trim())

        return res.status(200).json({
            success: true,
            message: accessMode === "custom"
                ? `${user.firstname} has been given access to ${organization.name}`
                : `${user.firstname} is now an Owner of ${organization.name}`,
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Update an Owner's own details (name / email / contact) from the Owners screen.
// Owners live in different collections, so this dispatches on userModel just like the reset
// above, and re-checks Owner-of-this-org before writing. Only identity fields are editable
// here — role, permissions and org scope stay with Roles & Permissions, which is where the
// consequences of changing them are actually explained.
export const HandleUpdateOrgOwner = async (req, res) => {
    try {
        const { organizationID } = req.params
        const { userId, userModel, firstname, lastname, email, contactnumber } = req.body

        if (!userId) {
            return res.status(400).json({ success: false, message: "Owner is required" })
        }
        if (!firstname || !String(firstname).trim()) {
            return res.status(400).json({ success: false, message: "First name is required" })
        }
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ success: false, message: "Please provide a valid email address" })
        }
        if (contactnumber && !/^\d{10}$/.test(String(contactnumber))) {
            return res.status(400).json({ success: false, message: "Contact number must be exactly 10 digits" })
        }
        // Was relying entirely on the route's authorize('ORG_EDIT') to have already scoped
        // :organizationID — bare authorize() no-ops for any account with no PermissionAssignment
        // row, so an out-of-scope HR-Admin could rewrite ANY tenant's Owner identity fields.
        if (!(await guardOrgScope(req, res, organizationID))) return

        const ownerRole = await findOwnerRole()
        if (!ownerRole) {
            return res.status(400).json({ success: false, message: "Owner role is not configured" })
        }

        const orgId = new mongoose.Types.ObjectId(organizationID.toString())
        const assignment = await PermissionAssignment.findOne({
            user: userId,
            roles: ownerRole._id,
            isActive: true,
            $or: [{ scopeOrganizationIDs: orgId }, { scopeOrganizationIDs: { $size: 0 } }],
        }).select("userModel").lean()
        if (!assignment) {
            return res.status(404).json({ success: false, message: "That user is not an Owner of this organization" })
        }

        const modelName = userModel || assignment.userModel || "HumanResources"
        let Model
        try {
            Model = getModel(modelName)
        } catch {
            return res.status(400).json({ success: false, message: `Unsupported owner type: ${modelName}` })
        }

        const user = await Model.findById(userId)
        if (!user) {
            return res.status(404).json({ success: false, message: "Owner account not found" })
        }

        // Email/contact are login identifiers — don't let an edit collide with another account
        // in the SAME collection and silently break one of the two logins.
        if (email && email !== user.email) {
            const clash = await Model.findOne({ email, _id: { $ne: user._id } }).select("_id").lean()
            if (clash) {
                return res.status(400).json({ success: false, message: "Another account in this collection already uses that email" })
            }
        }
        if (contactnumber && contactnumber !== user.contactnumber) {
            const clash = await Model.findOne({ contactnumber, _id: { $ne: user._id } }).select("_id").lean()
            if (clash) {
                return res.status(400).json({ success: false, message: "Another account in this collection already uses that contact number" })
            }
        }

        const before = { firstname: user.firstname, lastname: user.lastname, email: user.email, contactnumber: user.contactnumber }

        user.firstname = String(firstname).trim()
        user.lastname = lastname != null ? String(lastname).trim() : user.lastname
        if (email) user.email = email
        if (contactnumber) user.contactnumber = contactnumber
        await user.save()

        logAction(req, "UPDATE", modelName, user._id, modelName, before,
            { firstname: user.firstname, lastname: user.lastname, email: user.email, contactnumber: user.contactnumber },
            `Owner details updated: ${user.firstname} ${user.lastname || ""}`.trim())

        return res.status(200).json({
            success: true,
            message: "Owner updated successfully",
            data: { _id: user._id, firstname: user.firstname, lastname: user.lastname, email: user.email, contactnumber: user.contactnumber },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Bring an Owner's HR and Employee logins back onto ONE password, without choosing a new one.
//
// This is the UI equivalent of scripts/linkOwnerEmployeeAccounts.js. It exists because the
// symptom is invisible otherwise: the person genuinely holds HR + Manager + Owner, but since
// UnifiedAuth tries a single password against every collection, whichever record does not
// match is simply never reported — so the role switcher shows nothing to switch to.
//
// `source` decides which existing password survives; nothing is re-hashed, the hash is copied.
export const HandleSyncOwnerPasswords = async (req, res) => {
    try {
        const { organizationID } = req.params
        const { userId, source = "hr" } = req.body

        if (!userId) {
            return res.status(400).json({ success: false, message: "Owner is required" })
        }
        if (!["hr", "employee"].includes(source)) {
            return res.status(400).json({ success: false, message: 'source must be "hr" or "employee"' })
        }
        // Was relying entirely on the route's authorize('ORG_EDIT') to have already scoped
        // :organizationID — bare authorize() no-ops for any account with no PermissionAssignment
        // row, so an out-of-scope HR-Admin could overwrite ANY tenant's Owner credentials.
        if (!(await guardOrgScope(req, res, organizationID))) return

        const ownerRole = await findOwnerRole()
        if (!ownerRole) {
            return res.status(400).json({ success: false, message: "Owner role is not configured" })
        }

        const orgId = new mongoose.Types.ObjectId(organizationID.toString())
        const assignment = await PermissionAssignment.findOne({
            user: userId,
            roles: ownerRole._id,
            isActive: true,
            $or: [{ scopeOrganizationIDs: orgId }, { scopeOrganizationIDs: { $size: 0 } }],
        }).select("userModel").lean()
        if (!assignment) {
            return res.status(404).json({ success: false, message: "That user is not an Owner of this organization" })
        }

        // Resolve the pair by email, whichever side was clicked.
        const clickedModel = assignment.userModel || "HumanResources"
        let ClickedModel
        try { ClickedModel = getModel(clickedModel) } catch {
            return res.status(400).json({ success: false, message: `Unsupported owner type: ${clickedModel}` })
        }
        const clicked = await ClickedModel.findById(userId).select("email firstname lastname")
        if (!clicked?.email) {
            return res.status(400).json({ success: false, message: "This owner has no email, so their logins cannot be matched up" })
        }

        const hr = await HumanResources.findOne({ email: clicked.email }).select("password firstname")
        const emp = await Employee.findOne({ email: clicked.email }).select("password")
        if (!hr || !emp) {
            return res.status(400).json({ success: false, message: "This owner does not have both an HR and an Employee login, so there is nothing to sync" })
        }
        if (hr.password === emp.password) {
            return res.status(200).json({ success: true, message: "Already in sync — one password already opens both." })
        }

        if (source === "hr") {
            await Employee.updateOne({ _id: emp._id }, { $set: { password: hr.password } })
        } else {
            await HumanResources.updateOne({ _id: hr._id }, { $set: { password: emp.password } })
        }

        logAction(req, "UPDATE", clickedModel, clicked._id, clickedModel, null, null,
            `Owner logins re-synced onto the ${source.toUpperCase()} password: ${clicked.firstname} ${clicked.lastname || ""}`.trim())

        return res.status(200).json({
            success: true,
            message: `Done — their ${source === "hr" ? "HR" : "Employee"} password now opens both logins, so every role shows up at sign-in.`,
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Reset an Owner's password from the org edit screen's Owners panel.
// Owners live in different collections (HR / Employee / Admin), so this dispatches on the
// userModel the list returned instead of making the caller pick the right reset endpoint.
// Gated identically to the owners list (ORG_EDIT, org-scoped) — and it verifies the target
// really is an Owner of THIS org, so the route can't be used to reset arbitrary accounts.
export const HandleResetOwnerPassword = async (req, res) => {
    try {
        const { organizationID } = req.params
        const { userId, userModel, newPassword } = req.body

        if (!userId || !newPassword) {
            return res.status(400).json({ success: false, message: "Owner and new password are required" })
        }
        if (newPassword.length < 6) {
            return res.status(400).json({ success: false, message: "Password must be at least 6 characters long" })
        }
        // Was relying entirely on the route's authorize('ORG_EDIT') to have already scoped
        // :organizationID to the caller — but bare authorize() is a no-op for any account
        // with no PermissionAssignment row (the common case for a plain HR account), so an
        // out-of-scope HR-Admin could reset ANY tenant's Owner password. Explicit check here
        // as the real boundary, not a route-middleware assumption.
        if (!(await guardOrgScope(req, res, organizationID))) return

        const ownerRole = await findOwnerRole()
        if (!ownerRole) {
            return res.status(400).json({ success: false, message: "Owner role is not configured" })
        }

        // Confirm this user actually owns this org before touching their credentials.
        const orgId = new mongoose.Types.ObjectId(organizationID.toString())
        const assignment = await PermissionAssignment.findOne({
            user: userId,
            roles: ownerRole._id,
            isActive: true,
            $or: [{ scopeOrganizationIDs: orgId }, { scopeOrganizationIDs: { $size: 0 } }],
        }).select("userModel").lean()
        if (!assignment) {
            return res.status(404).json({ success: false, message: "That user is not an Owner of this organization" })
        }

        const modelName = userModel || assignment.userModel || "HumanResources"
        let Model
        try {
            Model = getModel(modelName)
        } catch {
            return res.status(400).json({ success: false, message: `Unsupported owner type: ${modelName}` })
        }

        const user = await Model.findById(userId)
        if (!user) {
            return res.status(404).json({ success: false, message: "Owner account not found" })
        }

        const hashed = await bcrypt.hash(newPassword, 10)
        user.password = hashed
        await user.save()

        // Apply the SAME hash to their counterpart record on the same email.
        //
        // UnifiedAuth derives availableRoles by trying one password against every collection,
        // so letting the two drift is what silently reduces a multi-role person to a single
        // role at login. Resetting only the record you clicked is how they drifted in the
        // first place, so a reset here always re-syncs both.
        const counterparts = []
        if (user.email) {
            if (modelName !== "Employee") {
                const emp = await Employee.findOne({ email: user.email }).select("_id")
                if (emp) { await Employee.updateOne({ _id: emp._id }, { $set: { password: hashed } }); counterparts.push("Employee") }
            }
            if (modelName !== "HumanResources") {
                const hr = await HumanResources.findOne({ email: user.email }).select("_id")
                if (hr) { await HumanResources.updateOne({ _id: hr._id }, { $set: { password: hashed } }); counterparts.push("HR") }
            }
        }

        logAction(req, "RESET_PASSWORD", modelName, user._id, modelName, null, null,
            `Owner password reset: ${user.firstname} ${user.lastname || ""}`.trim())

        return res.status(200).json({
            success: true,
            message: counterparts.length
                ? `Password reset — their ${counterparts.join(" and ")} login now uses the same password, so all their roles appear at sign-in.`
                : "Owner password reset successfully",
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}
