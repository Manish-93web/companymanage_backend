// ─────────────────────────────────────────────────────────────────────────────
//  Demo Tenant Seeder — Extended (1 of 5) — scripts/seedDemoTenantExtended.js
// ─────────────────────────────────────────────────────────────────────────────
//  PREREQUISITE: run scripts/seedDemoTenant.js FIRST — this script reads its
//  Organization/Departments/Designations/Employees/LeaveTypes/HR-staff rather
//  than recreating them.
//
//  Adds: JobGrade, Lookup (leave-adjustment reason domain), Team,
//  ApprovalWorkflow, AppNotification, WorkingHours, HolidayCalendar (+ links
//  the base seeder's existing Holiday rows to it), LeavePlan, LeaveAdjustment,
//  LeaveEncashment.
//
//  Same properties as seedDemoTenant.js: NO RESET, idempotent (safe to re-run
//  — every insert either upserts on a real/synthetic natural key or is guarded
//  by a "does this already exist" check first), notifications suppressed.
//
//  USAGE: MONGODB_URI="mongodb://.../ems_tenant_demo" node scripts/seedDemoTenantExtended.js
//  Optional: DEMO_TENANT_CODE=DEMO (which org to fill; defaults below)
// ─────────────────────────────────────────────────────────────────────────────

import mongoose from 'mongoose'
import dotenv from 'dotenv'

import { Organization } from '../models/Organization.model.js'
import { Department } from '../models/Department.model.js'
import { Designation } from '../models/Designation.model.js'
import { Employee } from '../models/Employee.model.js'
import { LeaveType } from '../models/LeaveType.model.js'
import { Holiday } from '../models/Holiday.model.js'
import { HumanResources } from '../models/HR.model.js'
import { JobGrade } from '../models/JobGrade.model.js'
import { Lookup } from '../models/Lookup.model.js'
import { Team } from '../models/Team.model.js'
import { ApprovalWorkflow } from '../models/ApprovalWorkflow.model.js'
import { AppNotification } from '../models/AppNotification.model.js'
import { WorkingHours } from '../models/WorkingHours.model.js'
import { HolidayCalendar } from '../models/HolidayCalendar.model.js'
import { LeavePlan } from '../models/LeavePlan.model.js'
import { LeaveAdjustment } from '../models/LeaveAdjustment.model.js'
import { LeaveEncashment } from '../models/LeaveEncashment.model.js'

dotenv.config()

const TENANT_CODE = (process.env.DEMO_TENANT_CODE || 'DEMO').toUpperCase()
const EMP_PREFIX = 'DEMO'

const log = (...a) => console.log('[seedDemoTenantExtended]', ...a)

const utcMidnight = (d) => { const x = new Date(d); x.setUTCHours(0, 0, 0, 0); return x }
const firstOfMonth = (y, m) => new Date(Date.UTC(y, m - 1, 1))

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

// ── JobGrade ─────────────────────────────────────────────────────────────────
const seedJobGrades = async (orgId) => {
    const defs = [
        { name: 'L1 - Associate', code: 'L1', level: 1, description: 'Entry-level individual contributor.' },
        { name: 'L2 - Senior Associate', code: 'L2', level: 2, description: 'Experienced individual contributor.' },
        { name: 'L3 - Lead', code: 'L3', level: 3, description: 'Team lead / senior specialist.' },
        { name: 'L4 - Manager', code: 'L4', level: 4, description: 'People manager.' },
    ]
    const map = {}
    for (const d of defs) {
        const { name, ...rest } = d
        let doc = await JobGrade.findOne({ organizationID: orgId, name })
        if (!doc) doc = await JobGrade.create({ organizationID: orgId, name, ...rest })
        map[name] = doc
    }
    return map
}

// ── Lookup (only the domain the LeaveAdjustment demo rows below reference) ───
const seedLookups = async (orgId) => {
    const defs = [
        { code: 'system-migration', label: 'System Migration Correction' },
        { code: 'manual-correction', label: 'Manual Balance Correction' },
    ]
    const domain = 'leave.adjustment.reason'
    const out = []
    for (const d of defs) {
        const doc = await Lookup.findOneAndUpdate(
            { domain, organizationID: orgId, code: d.code },
            { $setOnInsert: { domain, organizationID: orgId, code: d.code, label: d.label, isActive: true, isSystemSeed: false } },
            { upsert: true, new: true },
        )
        out.push(doc)
    }
    return out
}

// ── Team ─────────────────────────────────────────────────────────────────────
const seedTeams = async (orgId, employeesByCode, depts) => {
    const manager = employeesByCode['DEMO0001'] // Aarav Sharma, Engineering Manager
    if (!manager) return []
    const defs = [
        { name: 'Platform Squad', description: 'Core platform & infra engineering.', members: ['DEMO0002', 'DEMO0003'] },
        { name: 'Product Squad', description: 'Feature delivery pod.', members: ['DEMO0004', 'DEMO0005'] },
    ]
    const out = []
    for (const d of defs) {
        let team = await Team.findOne({ organizationID: orgId, name: d.name })
        if (!team) {
            team = await Team.create({
                organizationID: orgId,
                name: d.name,
                description: d.description,
                manager: manager._id,
                teamLead: manager._id,
                members: d.members.map((c) => employeesByCode[c]?._id).filter(Boolean),
                color: '#3b82f6',
                capacity: 10,
            })
        }
        out.push(team)
    }
    return out
}

// ── ApprovalWorkflow (definitions only — no instances) ───────────────────────
const seedApprovalWorkflows = async (orgId) => {
    const defs = [
        { name: 'Standard Leave Approval', event: 'LEAVE_REQUEST', stages: [{ level: 1, type: 'ReportingManager' }] },
        { name: 'Loan Request Approval', event: 'LOAN_REQUEST', stages: [{ level: 1, type: 'ReportingManager' }, { level: 2, type: 'Permission', requiredPermission: 'LOAN_APPROVE' }] },
    ]
    const out = []
    for (const d of defs) {
        let wf = await ApprovalWorkflow.findOne({ organizationID: orgId, event: d.event })
        if (!wf) {
            wf = await ApprovalWorkflow.create({
                organizationID: orgId, name: d.name, event: d.event, stages: d.stages, isActive: true,
                description: `Demo ${d.name.toLowerCase()} workflow.`,
            })
        }
        out.push(wf)
    }
    return out
}

// ── AppNotification (org-wide, persistent — no expiresAt, so no TTL deletion) ─
const seedAppNotifications = async (orgId) => {
    const defs = [
        { title: 'Welcome to the new HR platform', body: 'Explore the new dashboard, notices, and self-service tools.', category: 'announcement', type: 'info', aggregationKey: 'demo-welcome' },
        { title: "What's New: Payroll reports", body: 'A new set of payroll and leave reports is now available under Reports.', category: 'whats_new', type: 'update', aggregationKey: 'demo-whats-new-payroll' },
        { title: 'Scheduled maintenance this weekend', body: 'The platform will be briefly unavailable for maintenance on Sunday 2-3 AM.', category: 'system', type: 'info', priority: 'high', aggregationKey: 'demo-maintenance' },
    ]
    for (const d of defs) {
        await AppNotification.findOneAndUpdate(
            { aggregationKey: d.aggregationKey },
            {
                $setOnInsert: {
                    title: d.title, body: d.body, category: d.category, type: d.type,
                    priority: d.priority || 'normal', targetType: 'org', targetOrgID: orgId,
                    isActive: true, createdByType: 'System', aggregationKey: d.aggregationKey,
                },
            },
            { upsert: true },
        )
    }
}

// ── WorkingHours (one active org config) ─────────────────────────────────────
const seedWorkingHours = async (orgId) => {
    const existing = await WorkingHours.findOne({ organizationID: orgId, isActive: true })
    if (existing) return existing
    const doc = await WorkingHours.create({
        organizationID: orgId,
        standardWorkingHours: 9,
        workingDaysPerWeek: 5,
        dayStartTime: '09:00',
        dayEndTime: '18:00',
        weeklyOffs: [{ day: 'Sunday', offType: 'Full', frequency: 'All' }],
        graceMinutes: 15,
        isActive: true,
    })
    await Organization.findByIdAndUpdate(orgId, { workingHoursConfigID: doc._id })
    return doc
}

// ── HolidayCalendar (one default calendar; back-link existing Holidays to it) ─
const seedHolidayCalendar = async (orgId) => {
    let cal = await HolidayCalendar.findOne({ organizationID: orgId, name: 'Default Calendar' })
    if (!cal) {
        cal = await HolidayCalendar.create({
            organizationID: orgId, name: 'Default Calendar', code: 'DEFAULT',
            description: 'Company-wide default holiday calendar.', isDefault: true, isActive: true,
            restrictedHolidayQuota: 2,
        })
    }
    // Additive only: stamp calendarID onto the base seeder's existing Holiday rows that
    // don't have one yet (calendarID:null is a permanent, meaningful "org default" state
    // per the model's own comment — this is a tidy-up, not required, but makes the new
    // Holiday Calendars page show real holiday counts instead of an empty calendar).
    await Holiday.updateMany({ organizationID: orgId, calendarID: null }, { $set: { calendarID: cal._id } })
    return cal
}

// ── LeavePlan (bundles the base seeder's 3 leave types, marked default) ──────
const seedLeavePlan = async (orgId, leaveTypes) => {
    const existing = await LeavePlan.findOne({ organizationID: orgId, name: 'Standard Plan' })
    if (existing) return existing
    return LeavePlan.create({
        organizationID: orgId,
        name: 'Standard Plan',
        description: 'Default leave entitlement bundle for all employees.',
        leaveTypes: leaveTypes.map((lt) => ({ leaveTypeID: lt._id })),
        isDefault: true,
        isActive: true,
        createdByType: 'HumanResources',
    })
}

// ── LeaveAdjustment (a couple of manual balance corrections) ────────────────
const seedLeaveAdjustments = async (orgId, employeesByCode, leaveTypes, lookups) => {
    const annual = leaveTypes.find((lt) => lt.name === 'Annual Leave')
    const sick = leaveTypes.find((lt) => lt.name === 'Sick Leave')
    if (!annual) return
    const now = new Date()
    const defs = [
        { empCode: 'DEMO0002', leaveType: annual, days: 2, reasonCategoryID: lookups[0]?._id, reasonNote: 'Carried over from legacy system.' },
        { empCode: 'DEMO0006', leaveType: sick || annual, days: -1, reasonCategoryID: lookups[1]?._id, reasonNote: 'Correction for duplicate grant.' },
    ]
    for (const d of defs) {
        const emp = employeesByCode[d.empCode]
        if (!emp) continue
        const effectiveMonth = firstOfMonth(now.getUTCFullYear(), now.getUTCMonth() + 1)
        const exists = await LeaveAdjustment.findOne({ employeeID: emp._id, leaveTypeID: d.leaveType._id, effectiveMonth, days: d.days })
        if (exists) continue
        await LeaveAdjustment.create({
            employeeID: emp._id, leaveTypeID: d.leaveType._id, organizationID: orgId,
            days: d.days, effectiveMonth, reasonCategoryID: d.reasonCategoryID, reasonNote: d.reasonNote,
            adjustedByType: 'HumanResources',
        })
    }
}

// ── LeaveEncashment (one illustrative record) ────────────────────────────────
const seedLeaveEncashment = async (orgId, employeesByCode, leaveTypes) => {
    const annual = leaveTypes.find((lt) => lt.name === 'Annual Leave')
    const emp = employeesByCode['DEMO0004']
    if (!annual || !emp) return
    const exists = await LeaveEncashment.findOne({ employee: emp._id, leaveType: annual._id })
    if (exists) return
    // encashedBy is required by the schema — attribute it to the demo HR staff login.
    const hr = await HumanResources.findOne({ email: 'hr@demo.hrms.local' })
    if (!hr) return
    await LeaveEncashment.create({
        employee: emp._id, leaveType: annual._id, organizationID: orgId,
        daysEncashed: 2, perDaySalary: 1200, totalAmount: 2400,
        encashedBy: hr._id, encashedByType: 'HumanResources', reason: 'Year-End', notes: 'Year-end encashment demo record.',
    })
}

const run = async () => {
    if (!process.env.MONGODB_URI) {
        log('ERROR: MONGODB_URI is not set. Point it at the demo tenant database.')
        process.exit(1)
    }
    await mongoose.connect(process.env.MONGODB_URI)
    log(`Connected to DB: ${mongoose.connection.name}`)

    const org = await resolveDemoOrg()
    if (!org) {
        log(`ERROR: No demo organization found. Run scripts/seedDemoTenant.js first.`)
        await mongoose.connection.close(); process.exit(1)
    }
    log(`Target organization: "${org.name}" (${org._id})`)

    const depts = await Department.find({ organizationID: org._id }).lean()
    const deptMap = Object.fromEntries(depts.map((d) => [d.name, d]))
    const employees = await Employee.find({ organizationID: org._id, empCode: { $regex: `^${EMP_PREFIX}` } })
    const employeesByCode = Object.fromEntries(employees.map((e) => [e.empCode.replace('/', ''), e]))  // existing rows may be 'DEMO/0001'
    const leaveTypes = await LeaveType.find({ organizationID: org._id })
    if (!employees.length || !leaveTypes.length) {
        log('ERROR: Base demo data (employees/leave types) not found. Run scripts/seedDemoTenant.js first.')
        await mongoose.connection.close(); process.exit(1)
    }
    log(`Found ${employees.length} demo employees, ${leaveTypes.length} leave types.`)

    await seedJobGrades(org._id);                                       log('Job grades ready.')
    const lookups = await seedLookups(org._id);                         log('Leave-adjustment-reason lookups ready.')
    await seedTeams(org._id, employeesByCode, deptMap);                 log('Teams ready.')
    await seedApprovalWorkflows(org._id);                               log('Approval workflow definitions ready.')
    await seedAppNotifications(org._id);                                log('App notifications ready.')
    await seedWorkingHours(org._id);                                    log('Working hours config ready.')
    await seedHolidayCalendar(org._id);                                 log('Holiday calendar ready (existing holidays linked).')
    await seedLeavePlan(org._id, leaveTypes);                           log('Leave plan ready.')
    await seedLeaveAdjustments(org._id, employeesByCode, leaveTypes, lookups); log('Leave adjustments ready.')
    await seedLeaveEncashment(org._id, employeesByCode, leaveTypes);    log('Leave encashment ready.')

    log('Extended seed (1 of 5) complete.')
    await mongoose.connection.close()
    process.exit(0)
}

run().catch(async (err) => {
    log('FATAL:', err?.message || err)
    try { await mongoose.connection.close() } catch { /* ignore */ }
    process.exit(1)
})
