// ─────────────────────────────────────────────────────────────────────────────
//  Demo Tenant Seeder  —  scripts/seedDemoTenant.js
// ─────────────────────────────────────────────────────────────────────────────
//  Populates ONE organization with a realistic, stable demo company for SALES /
//  TRAINING walkthroughs. Designed to run against a dedicated demo tenant DB.
//
//  Key properties (per product decision 2026-06-26):
//    • NO RESET — idempotent. Seeds once; re-running is a no-op for existing data.
//      (Reference data is upserted by natural key; employees are skipped if their
//       DEMO empCode already exists.) Nothing is ever deleted.
//    • NOTIFICATIONS SUPPRESSED — org.whatsappEnabled=false and every demo
//      employee gets whatsappOptIn=false with NO device.fcmToken, so a live demo
//      never fires real WhatsApp / push / email to anyone.
//    • UTC-midnight calendar dates (setUTCHours) for attendance — matches the
//      corrected stored-date convention; IST-local-midnight shifts records a day.
//
//  PREREQUISITE: the demo tenant must already be PROVISIONED (root Organization +
//  owner HR created via the Dedicated-DB provisioning flow / Admin UI). This
//  script only fills that org with sample data — it does not create the tenant,
//  the owner-HR login, or the TenantRegistry routing row.
//
//  USAGE (point MONGODB_URI at the demo tenant database):
//    MONGODB_URI="mongodb://.../ems_tenant_demo" node scripts/seedDemoTenant.js
//  Optional: DEMO_TENANT_CODE=DEMO  (which org to fill; defaults below)
//            DEMO_EMP_PASSWORD=Demo@123456
//
//  Resolves the target org by, in order: tenantCode === DEMO_TENANT_CODE →
//  isRootOrg:true → the only/first Organization in the DB.
// ─────────────────────────────────────────────────────────────────────────────

import mongoose from 'mongoose'
import dotenv from 'dotenv'
import bcrypt from 'bcrypt'

import { Organization } from '../models/Organization.model.js'
import { Department } from '../models/Department.model.js'
import { Designation } from '../models/Designation.model.js'
import { Employee } from '../models/Employee.model.js'
import { LeaveType } from '../models/LeaveType.model.js'
import { Holiday } from '../models/Holiday.model.js'
import { Attendance } from '../models/Attendance.model.js'
import { SalarySet } from '../models/SalarySet.model.js'
import { StatutoryConfig } from '../models/StatutoryConfig.model.js'
import { Salary } from '../models/Salary.model.js'
import { HumanResources } from '../models/HR.model.js'
import { buildEmployeeDoc } from '../utils/employeeFactory.js'

dotenv.config()

const TENANT_CODE = (process.env.DEMO_TENANT_CODE || 'DEMO').toUpperCase()
const EMP_PASSWORD = process.env.DEMO_EMP_PASSWORD || 'Demo@123456'
const EMP_PREFIX = 'DEMO'   // empCode prefix → also the idempotency marker

const log = (...a) => console.log('[seedDemoTenant]', ...a)

// UTC-midnight (NOT local) — see project_attendance_date_utc_midnight.
const utcMidnight = (d) => {
    const x = new Date(d)
    x.setUTCHours(0, 0, 0, 0)
    return x
}

// Upsert a reference doc by natural key; returns the (existing or created) doc.
const upsert = async (Model, query, defaults) => {
    const existing = await Model.findOne(query)
    if (existing) return existing
    return Model.create({ ...query, ...defaults })
}

const resolveDemoOrg = async () => {
    // DEMO_ORG_ID pins the target org explicitly — needed when the demo org lives in a
    // SHARED database next to real orgs, where the isRootOrg fallback below would
    // pick the wrong (real) organization.
    if (process.env.DEMO_ORG_ID) return Organization.findById(process.env.DEMO_ORG_ID)
    let org = await Organization.findOne({ tenantCode: TENANT_CODE })
    if (!org) org = await Organization.findOne({ isRootOrg: true })
    if (!org) {
        const count = await Organization.countDocuments()
        if (count === 1) org = await Organization.findOne()
    }
    return org
}

const seedLeaveTypes = async (orgId) => {
    const defs = [
        { name: 'Annual Leave', maxDays: 12, isPaid: true, carryForward: true, maxCarryForward: 5, description: 'Earned / privilege leave.' },
        { name: 'Sick Leave', maxDays: 6, isPaid: true, description: 'Medical leave.' },
        { name: 'Casual Leave', maxDays: 6, isPaid: true, description: 'Short-notice personal leave.' },
    ]
    const out = []
    for (const d of defs) {
        const { name, maxDays, ...rest } = d
        out.push(await upsert(LeaveType, { organizationID: orgId, name }, { maxDays, ...rest }))
    }
    return out
}

const seedDepartments = async (orgId) => {
    const defs = [
        { name: 'Engineering', code: 'ENG', description: 'Product engineering team.' },
        { name: 'Sales', code: 'SAL', description: 'Sales & business development.' },
        { name: 'HR & Admin', code: 'HRA', description: 'People operations & administration.' },
    ]
    const map = {}
    for (const d of defs) {
        const { name, ...rest } = d
        map[name] = await upsert(Department, { organizationID: orgId, name }, rest)
    }
    return map
}

const seedDesignations = async (orgId) => {
    const defs = [
        { name: 'Software Engineer', code: 'SE', description: 'Individual contributor — engineering.' },
        { name: 'Senior Software Engineer', code: 'SSE', description: 'Senior IC — engineering.' },
        { name: 'Engineering Manager', code: 'EM', description: 'People manager — engineering.' },
        { name: 'Sales Executive', code: 'SX', description: 'Field / inside sales.' },
        { name: 'HR Executive', code: 'HX', description: 'HR operations.' },
    ]
    const map = {}
    for (const d of defs) {
        const { name, ...rest } = d
        map[name] = await upsert(Designation, { organizationID: orgId, name }, rest)
    }
    return map
}

// Org-level salary component library (used by the payroll engine + onboarding UI).
const seedSalarySets = async (orgId) => {
    const defs = [
        { name: 'Basic', type: 'Earning', calcType: 'Flat', category: 'Basic', taxability: 'Taxable', includeInPFBase: true, includeInESIBase: true, includeInGratuityBase: true, includeInBonusBase: true, description: 'Basic pay.' },
        { name: 'House Rent Allowance', type: 'Earning', calcType: 'Percentage', category: 'Allowance', taxability: 'PartiallyTaxable', taxSection: '10(13A)', includeInESIBase: true, formulaConfig: { percentage: 40 }, description: '40% of Basic.' },
        { name: 'Conveyance Allowance', type: 'Earning', calcType: 'Flat', category: 'Allowance', taxability: 'Taxable', includeInESIBase: true, description: 'Travel allowance.' },
        { name: 'Provident Fund', type: 'Deduction', calcType: 'Percentage', category: 'StatutoryDeduction', taxability: 'NonTaxable', formulaConfig: { percentage: 12 }, description: '12% of Basic (employee share).' },
        { name: 'Professional Tax', type: 'Deduction', calcType: 'Flat', category: 'StatutoryDeduction', taxability: 'NonTaxable', description: 'State professional tax.' },
    ]
    const map = {}
    for (const d of defs) {
        const { name, ...rest } = d
        map[name] = await upsert(SalarySet, { organizationID: orgId, name }, rest)
    }
    return map
}

// Statutory engine config — DEMO ORG ONLY. This is per-org opt-in; we deliberately do
// NOT flip any global defaults (every other company stays OFF via the schema defaults).
// With this on, the engine swaps the flat salary-set PT/PF for slab-based PT (state) and
// ceiling-capped PF — the greytHR-correct treatment (PT stays ₹200 by slab; PF = 12% of
// min(Basic, ₹15,000) = ₹1,800), instead of linearly pro-rating the flat components.
const seedStatutoryConfig = async (orgId) => {
    return upsert(StatutoryConfig, { organizationID: orgId }, {
        // PF — employee 12%, restricted to the ₹15,000 EPF wage ceiling (greytHR default).
        pfEnabled: true,
        pfEmployeePercent: 12,
        pfEmployerPercent: 12,
        pfWageCeiling: 15000,
        pfApplyOnComponents: ['Basic', 'DA'],
        // ESI — off (demo salaries are above the ₹21,000 ceiling → exempt anyway).
        esiEnabled: false,
        // PT — Maharashtra slabs (reuses the model's built-in table; no hardcoding).
        // Includes the February ₹300 special (febExtra) so YTD PT lands on ₹2,500.
        ptEnabled: true,
        ptState: 'Maharashtra',
        ptSlabs: StatutoryConfig.getDefaultPTSlabs('Maharashtra'),
        // LWF — Maharashtra (₹25 EE / ₹75 ER, half-yearly Jun & Dec); reuses the built-in table.
        lwfEnabled: true,
        lwfState: 'Maharashtra',
        ...StatutoryConfig.getDefaultLWF('Maharashtra'),
        // TDS — left off here; toggle per demo needs. When enabled it uses the default
        // YTD projection method (tdsProjectionMethod defaults to 'YTD').
        tdsEnabled: false,
        taxRegime: 'New',
    })
}

const seedHolidays = async (orgId) => {
    const yr = new Date().getUTCFullYear()
    const defs = [
        { name: 'New Year', m: 1, d: 1 },
        { name: 'Republic Day', m: 1, d: 26 },
        { name: 'Independence Day', m: 8, d: 15 },
        { name: 'Gandhi Jayanti', m: 10, d: 2 },
        { name: 'Diwali', m: 11, d: 1 },
        { name: 'Christmas', m: 12, d: 25 },
    ]
    for (const h of defs) {
        const date = utcMidnight(new Date(Date.UTC(yr, h.m - 1, h.d)))
        await upsert(Holiday, { organizationID: orgId, name: h.name, date }, { description: `${h.name} holiday.` })
    }
}

// 9 employees: 1 Engineering Manager (role Manager) + 8 reports across 3 depts.
const buildRoster = (depts, desigs) => ([
    { firstname: 'Aarav', lastname: 'Sharma', dept: 'Engineering', desig: 'Engineering Manager', role: 'Manager', basic: 80000, isManager: true },
    { firstname: 'Vivaan', lastname: 'Patel', dept: 'Engineering', desig: 'Senior Software Engineer', role: 'Employee', basic: 55000 },
    { firstname: 'Aditya', lastname: 'Iyer', dept: 'Engineering', desig: 'Software Engineer', role: 'Employee', basic: 38000 },
    { firstname: 'Diya', lastname: 'Nair', dept: 'Engineering', desig: 'Software Engineer', role: 'Employee', basic: 36000 },
    { firstname: 'Ananya', lastname: 'Reddy', dept: 'Engineering', desig: 'Senior Software Engineer', role: 'Employee', basic: 52000 },
    { firstname: 'Kabir', lastname: 'Singh', dept: 'Sales', desig: 'Sales Executive', role: 'Employee', basic: 32000 },
    { firstname: 'Ishaan', lastname: 'Gupta', dept: 'Sales', desig: 'Sales Executive', role: 'Employee', basic: 30000 },
    { firstname: 'Myra', lastname: 'Joshi', dept: 'HR & Admin', desig: 'HR Executive', role: 'Employee', basic: 34000 },
    { firstname: 'Saanvi', lastname: 'Mehta', dept: 'HR & Admin', desig: 'HR Executive', role: 'Employee', basic: 33000 },
].map((e, i) => ({
    ...e,
    empCode: `${EMP_PREFIX}${String(i + 1).padStart(4, '0')}`,
    email: `${e.firstname}.${e.lastname}`.toLowerCase() + '@demo.hrms.local',
    contactnumber: `90000${String(10000 + i).slice(-5)}`,
    department: depts[e.dept]?._id,
    designation: desigs[e.desig]?._id,
})))

const seedEmployees = async (orgId, roster, leaveTypes, passwordHash) => {
    const leaveBalance = leaveTypes.map(lt => ({
        leaveType: lt._id,
        openingBalance: lt.maxDays,
        balance: lt.maxDays,
        taken: 0,
        encashedDays: 0,
    }))

    // Pass 1 — create everyone (manager first so reports can link to it).
    const created = {}
    const ordered = [...roster].sort((a, b) => (b.isManager ? 1 : 0) - (a.isManager ? 1 : 0))
    for (const r of ordered) {
        // Match by email too — an employee may already exist under another empCode format
        // (e.g. 'DEMO/0001'); creating it again would hit the unique email index.
        const existing = await Employee.findOne({ organizationID: orgId, $or: [{ empCode: r.empCode }, { email: r.email }] })
        if (existing) { created[r.empCode] = existing; continue }
        const doc = buildEmployeeDoc(
            {
                firstname: r.firstname,
                lastname: r.lastname,
                email: r.email,
                contactnumber: r.contactnumber,
                organizationID: orgId,
                joiningDate: utcMidnight(new Date(Date.UTC(new Date().getUTCFullYear() - 1, 0, 10))),
                nationality: 'Indian',
            },
            { department: r.department, designation: r.designation },
            {
                passwordHash,
                role: r.role,
                empCode: r.empCode,
                status: 'Active',
                leaveBalance,
                createdByType: 'HumanResources',
            }
        )
        // Notification suppression — never ping real channels during a demo.
        doc.whatsappOptIn = false
        created[r.empCode] = await Employee.create(doc)
    }

    // Pass 2 — link every non-manager report to the manager.
    const manager = roster.find(r => r.isManager)
    if (manager) {
        const mgrDoc = created[manager.empCode]
        for (const r of roster) {
            if (r.isManager) continue
            const emp = created[r.empCode]
            if (!emp) continue
            const has = (emp.reportingManagerIDs || []).some(id => id?.toString() === mgrDoc._id.toString())
            if (!has) {
                emp.reportingManagerIDs = [mgrDoc._id]
                await emp.save()
            }
        }
    }
    return created
}

// Per-employee current-month Salary so the payroll pages show populated data.
const seedSalaries = async (orgId, roster, createdEmployees, sets) => {
    const now = new Date()
    const month = now.getUTCMonth() + 1
    const year = now.getUTCFullYear()
    const org = await Organization.findById(orgId).lean()
    const currency = org?.currency || 'INR'

    for (const r of roster) {
        const emp = createdEmployees[r.empCode]
        if (!emp) continue
        const exists = await Salary.findOne({ employee: emp._id, organizationID: orgId, month, year })
        if (exists) continue

        const basic = r.basic
        const hra = Math.round(basic * 0.40)
        const conveyance = 1600
        const pf = Math.round(basic * 0.12)
        const pt = 200

        const earnings = basic + hra + conveyance
        const deductions = pf + pt
        const netpay = earnings - deductions

        await Salary.create({
            employee: emp._id,
            organizationID: orgId,
            basicpay: basic,
            bonuses: 0,
            deductions,
            netpay,
            totalSalary: earnings,
            currency,
            month,
            year,
            status: 'Pending',
            salarySets: [
                { set: sets['Basic']._id, value: basic, amount: basic },
                { set: sets['House Rent Allowance']._id, value: 40, amount: hra },
                { set: sets['Conveyance Allowance']._id, value: conveyance, amount: conveyance },
                { set: sets['Provident Fund']._id, value: 12, amount: pf },
                { set: sets['Professional Tax']._id, value: pt, amount: pt },
            ],
        })
    }
}

// Last 7 calendar days of attendance (skip Sat/Sun), realistic check-in/out.
const seedAttendance = async (orgId, createdEmployees) => {
    const today = new Date()
    for (let offset = 0; offset < 7; offset++) {
        const d = new Date(today)
        d.setUTCDate(d.getUTCDate() - offset)
        const dow = d.getUTCDay()                 // 0=Sun, 6=Sat
        if (dow === 0 || dow === 6) continue
        const date = utcMidnight(d)

        for (const emp of Object.values(createdEmployees)) {
            // ~15% random absences on past days (not today) for a realistic spread.
            if (offset > 0 && Math.random() > 0.85) continue
            const exists = await Attendance.findOne({ employee: emp._id, date })
            if (exists) continue

            const checkIn = new Date(date)
            checkIn.setUTCHours(9, Math.floor(Math.random() * 40), 0, 0)   // ~09:00–09:40
            const hasCheckOut = offset > 0 || Math.random() > 0.3
            let checkOut = null
            if (hasCheckOut) {
                checkOut = new Date(date)
                checkOut.setUTCHours(17 + Math.floor(Math.random() * 2), Math.floor(Math.random() * 60), 0, 0)
            }
            await Attendance.create({
                employee: emp._id,
                organizationID: orgId,
                date,
                logs: [{ checkIn, checkOut, checkInStatus: 'On-site', checkOutStatus: hasCheckOut ? 'On-site' : 'Unknown' }],
                approvalDetails: { status: 'Approved' },
            })
        }
    }
}

const OWNER_EMAIL = 'owner@demo.hrms.local'

// A distinct HR staff login (separate from the tenant Owner), so the demo has a
// clean login for every role: Owner, HR, Manager, Employee.
const seedHRStaff = async (orgId, passwordHash, deptId) => {
    const email = 'hr@demo.hrms.local'
    const exists = await HumanResources.findOne({ email })
    if (exists) return exists
    return HumanResources.create({
        firstname: 'Neha',
        lastname: 'Verma',
        email,
        password: passwordHash,
        contactnumber: '9000000099',
        role: 'HR',
        isverified: true,
        organizationID: orgId,
        department: deptId || undefined,
        createdByType: 'Admin',
    })
}

// Strategy A: there is no per-tenant instance boot, so the tenant DB's system
// masters (permissions, roles, lookups) must be seeded here, and the Owner must be
// promoted to the Owner super-role — exactly what an instance boot used to do.
// In this standalone script the default mongoose connection IS the tenant DB, so
// these boot-seeders write straight into it.
const seedMastersAndOwner = async () => {
    const { seedPermissionsRegistry } = await import('../utils/seedPermissions.js')
    await seedPermissionsRegistry()
    const { seedDefaultRoles } = await import('../utils/seedDefaultRoles.js')
    await seedDefaultRoles()
    const { seedLookups } = await import('../utils/seedLookups.js')
    await seedLookups()
    if (process.env.DEMO_ORG_ID) {
        // Shared DB: bootstrapDedicatedOwner scopes the Owner role to the DB's isRootOrg,
        // which here is a DIFFERENT (real) org. Scope it to the demo org only instead.
        const owner = await HumanResources.findOne({ email: OWNER_EMAIL })
        const { PermissionAssignment } = await import('../models/PermissionAssignment.model.js')
        const existing = owner && await PermissionAssignment.findOne({ user: owner._id, userModel: 'HumanResources' })
        if (owner && !(existing?.roles?.length)) {
            const { assignOwnerRole } = await import('../utils/ownerAssignment.js')
            await assignOwnerRole({ userId: owner._id, userModel: 'HumanResources', orgIds: [process.env.DEMO_ORG_ID] })
            log(`Owner role assigned to ${OWNER_EMAIL}, scoped to the demo org only.`)
        }
    } else {
        const { bootstrapDedicatedOwner } = await import('../utils/tenantOwnerBootstrap.js')
        await bootstrapDedicatedOwner(OWNER_EMAIL)
    }
}

const run = async () => {
    if (!process.env.MONGODB_URI) {
        log('ERROR: MONGODB_URI is not set. Point it at the demo tenant database.')
        process.exit(1)
    }
    await mongoose.connect(process.env.MONGODB_URI)
    const dbName = mongoose.connection.name
    log(`Connected to DB: ${dbName}`)

    const org = await resolveDemoOrg()
    if (!org) {
        log(`ERROR: No demo organization found (looked for tenantCode='${TENANT_CODE}', then isRootOrg).`)
        log('Provision the demo tenant first (root Organization + owner HR), then re-run.')
        await mongoose.connection.close()
        process.exit(1)
    }
    log(`Target organization: "${org.name}" (${org._id})`)

    // Notification suppression at the org master switch.
    if (org.whatsappEnabled !== false) {
        org.whatsappEnabled = false
        await org.save()
        log('Set organization.whatsappEnabled = false (demo suppression).')
    }

    const passwordHash = await bcrypt.hash(EMP_PASSWORD, 10)

    const leaveTypes = await seedLeaveTypes(org._id);   log(`Leave types ready: ${leaveTypes.length}`)
    const depts = await seedDepartments(org._id);       log(`Departments ready: ${Object.keys(depts).length}`)
    const desigs = await seedDesignations(org._id);     log(`Designations ready: ${Object.keys(desigs).length}`)
    const sets = await seedSalarySets(org._id);         log(`Salary components ready: ${Object.keys(sets).length}`)
    await seedStatutoryConfig(org._id);                  log('Statutory config ready (PF ceiling ₹15k + PT Maharashtra (Feb ₹300) + LWF; demo org only).')
    await seedHolidays(org._id);                         log('Holidays ready.')

    const roster = buildRoster(depts, desigs)
    const createdEmployees = await seedEmployees(org._id, roster, leaveTypes, passwordHash)
    log(`Employees ready: ${Object.keys(createdEmployees).length}`)

    await seedSalaries(org._id, roster, createdEmployees, sets);  log('Per-employee salaries ready.')
    await seedAttendance(org._id, createdEmployees);             log('Attendance (last 7 days) ready.')

    // System masters + Owner promotion (Strategy A: no instance boot to do this).
    await seedMastersAndOwner();                                 log('Masters (permissions/roles/lookups) + Owner role ready.')
    const hrStaff = await seedHRStaff(org._id, passwordHash, depts['HR & Admin']?._id)
    log(`HR staff login ready: ${hrStaff.email}`)

    // Find the seeded Manager + an Employee for a clean per-role login list.
    const manager = roster.find(r => r.isManager)
    const employee = roster.find(r => !r.isManager)

    log('──────────────────────────────────────────────')
    log('Demo tenant seeded (idempotent, no reset). Logins (password: ' + EMP_PASSWORD + '):')
    log(`  Owner : ${OWNER_EMAIL}`)
    log(`  HR    : ${hrStaff.email}`)
    log(`  Manager : ${manager?.email}`)
    log(`  Employee: ${employee?.email}`)
    log('──────────────────────────────────────────────')

    await mongoose.connection.close()
    process.exit(0)
}

run().catch(async (err) => {
    log('FATAL:', err?.message || err)
    try { await mongoose.connection.close() } catch { /* ignore */ }
    process.exit(1)
})
