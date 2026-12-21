// ─────────────────────────────────────────────────────────────────────────────
//  Demo Tenant Seeder — Lifecycle, Policy/Field, Payroll extras & Tax (5 of 5)
//  scripts/seedDemoTenantLifecyclePolicyPayroll.js
// ─────────────────────────────────────────────────────────────────────────────
//  PREREQUISITE: run scripts/seedDemoTenant.js first (Organization/Employees/
//  SalarySets/Salaries).
//
//  Adds: Resignation → ExitChecklist → FullFinalSettlement (one linked chain),
//  Probation, Policy, ClientLocation, VisitSchedule, Notice, SalaryRevision,
//  Arrear, IncentiveType, Incentive, SalaryCalculation (one per employee for
//  the current month), TaxDeclaration, TaxConfig, TDSChallan.
//
//  Deliberately NOT seeded: Deputation — the model requires a genuinely
//  separate HOST organization distinct from the demo org's own; fabricating a
//  second org just to populate one field would misrepresent a single-org demo
//  tenant as multi-org, so this is skipped rather than half-built.
//
//  NO RESET, idempotent, notifications suppressed.
//
//  USAGE: MONGODB_URI="mongodb://.../ems_tenant_demo" node scripts/seedDemoTenantLifecyclePolicyPayroll.js
// ─────────────────────────────────────────────────────────────────────────────

import mongoose from 'mongoose'
import dotenv from 'dotenv'

import { Organization } from '../models/Organization.model.js'
import { Employee } from '../models/Employee.model.js'
import { HumanResources } from '../models/HR.model.js'
import { Salary } from '../models/Salary.model.js'
import { SalarySet } from '../models/SalarySet.model.js'
import { Resignation } from '../models/Resignation.model.js'
import { ExitChecklist, DEFAULT_CHECKLIST_ITEMS } from '../models/ExitChecklist.model.js'
import { FullFinalSettlement } from '../models/FullFinalSettlement.model.js'
import { Probation } from '../models/Probation.model.js'
import { Policy } from '../models/Policy.model.js'
import { ClientLocation } from '../models/ClientLocation.model.js'
import { VisitSchedule } from '../models/VisitSchedule.model.js'
import { Notice } from '../models/Notice.model.js'
import { SalaryRevision } from '../models/SalaryRevision.model.js'
import { Arrear } from '../models/Arrear.model.js'
import { IncentiveType } from '../models/IncentiveType.model.js'
import { Incentive } from '../models/Incentive.model.js'
import { SalaryCalculation } from '../models/SalaryCalculation.model.js'
import { TaxDeclaration } from '../models/TaxDeclaration.model.js'
import { TaxConfig } from '../models/TaxConfig.model.js'
import { TDSChallan } from '../models/TDSChallan.model.js'

dotenv.config()

const TENANT_CODE = (process.env.DEMO_TENANT_CODE || 'DEMO').toUpperCase()
const EMP_PREFIX = 'DEMO'
const log = (...a) => console.log('[seedDemoTenantLifecyclePolicyPayroll]', ...a)
const utcMidnight = (d) => { const x = new Date(d); x.setUTCHours(0, 0, 0, 0); return x }
const daysAgo = (n) => utcMidnight(new Date(Date.now() - n * 86400000))
const daysFromNow = (n) => utcMidnight(new Date(Date.now() + n * 86400000))
const currentFY = () => {
    const now = new Date()
    const y = now.getUTCFullYear()
    return now.getUTCMonth() + 1 >= 4 ? `${y}-${String((y + 1) % 100).padStart(2, '0')}` : `${y - 1}-${String(y % 100).padStart(2, '0')}`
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

// ── Resignation → ExitChecklist → FullFinalSettlement (one linked chain) ────
const seedSeparationChain = async (orgId, employeesByCode, hr) => {
    const emp = employeesByCode['DEMO0007'] // Ishaan Gupta, Sales Executive
    if (!emp) return
    let resignation = await Resignation.findOne({ employee: emp._id, status: { $in: ['Submitted', 'Acknowledged', 'Accepted'] } })
    if (!resignation) {
        resignation = await Resignation.create({
            employee: emp._id, organizationID: orgId, proposedLastDay: daysFromNow(30), reason: 'Better Opportunity',
            reasonDetails: 'Accepted an offer with a shorter commute.', noticePeriodDays: 30, status: 'Accepted',
            confirmedLastDay: daysFromNow(30), acceptedByType: 'HumanResources', acceptedByName: hr ? `${hr.firstname} ${hr.lastname}` : '', acceptedAt: daysAgo(1),
            hrRemarks: 'Notice period confirmed.',
        })
    }
    if (resignation.status !== 'Accepted') return // ExitChecklist/FFS only make sense once Accepted

    let checklist = await ExitChecklist.findOne({ resignation: resignation._id })
    if (!checklist) {
        checklist = await ExitChecklist.create({
            employee: emp._id, resignation: resignation._id, organizationID: orgId,
            items: DEFAULT_CHECKLIST_ITEMS.map((i, idx) => ({ ...i, status: idx < 3 ? 'Completed' : 'Pending' })),
        })
    }

    const ffsExists = await FullFinalSettlement.findOne({ resignation: resignation._id })
    if (!ffsExists) {
        await FullFinalSettlement.create({
            employee: emp._id, resignation: resignation._id, organizationID: orgId, lastWorkingDay: resignation.confirmedLastDay || daysFromNow(30),
            earnings: [{ type: 'Last Month Salary', amount: 30000 }, { type: 'Leave Encashment', amount: 2400 }],
            deductions: [{ type: 'Notice Period Recovery', amount: 5000 }],
            status: 'Draft', generatedBy: hr?._id, generatedByType: 'HumanResources',
        })
    }
}

// ── Probation ──────────────────────────────────────────────────────────────────
const seedProbations = async (orgId, employeesByCode, hr) => {
    const plan = [
        { code: 'DEMO0008', status: 'Confirmed', startOffset: -180, durationMonths: 3 },
        { code: 'DEMO0009', status: 'On-Probation', startOffset: -30, durationMonths: 3 },
    ]
    for (const p of plan) {
        const emp = employeesByCode[p.code]
        if (!emp) continue
        const exists = await Probation.findOne({ employee: emp._id })
        if (exists) continue
        const start = daysAgo(-p.startOffset)
        const end = new Date(start); end.setUTCMonth(end.getUTCMonth() + p.durationMonths)
        const doc = { employee: emp._id, organizationID: orgId, probationStartDate: start, probationEndDate: end, durationMonths: p.durationMonths, status: p.status, createdBy: hr?._id, createdByType: 'HumanResources', createdByName: hr ? `${hr.firstname} ${hr.lastname}` : '', createdByRole: 'HR' }
        if (p.status === 'Confirmed') Object.assign(doc, { confirmedBy: hr?._id, confirmedByType: 'HumanResources', confirmedAt: end })
        await Probation.create(doc)
    }
}

// ── Policy ─────────────────────────────────────────────────────────────────────
const seedPolicies = async (orgId, hr) => {
    const defs = [
        { title: 'Code of Conduct', category: 'Code of Conduct', status: 'active', content: 'All employees are expected to maintain professionalism and integrity at work.' },
        { title: 'Leave & Attendance Policy', category: 'HR', status: 'active', content: 'Outlines leave entitlements, attendance expectations, and regularization process.' },
        { title: 'Data Security Policy (Draft)', category: 'IT', status: 'under_review', content: 'Draft guidelines for handling company and customer data securely.' },
    ]
    for (const d of defs) {
        const exists = await Policy.findOne({ organizationID: orgId, title: d.title })
        if (exists) continue
        await Policy.create({
            organizationID: orgId, title: d.title, category: d.category, policyType: 'inline', content: d.content,
            status: d.status, effectiveDate: daysAgo(30), version: '1.0',
            createdBy: hr?._id, creatorModel: 'HumanResources', applicableTo: { scope: 'all' },
        })
    }
}

// ── ClientLocation ─────────────────────────────────────────────────────────────
const seedClientLocations = async (orgId) => {
    const defs = [
        { name: 'Client HQ - Andheri', address: 'Andheri East, Mumbai, Maharashtra', lat: '19.1197', lng: '72.8697' },
        { name: 'Client Office - BKC', address: 'Bandra Kurla Complex, Mumbai, Maharashtra', lat: '19.0669', lng: '72.8679' },
    ]
    const out = {}
    for (const d of defs) {
        let doc = await ClientLocation.findOne({ organizationID: orgId, name: d.name })
        if (!doc) doc = await ClientLocation.create({ organizationID: orgId, name: d.name, address: d.address, location: { lat: d.lat, lng: d.lng }, radiusMeters: 200 })
        out[d.name] = doc
    }
    return out
}

// ── VisitSchedule ──────────────────────────────────────────────────────────────
const seedVisitSchedules = async (orgId, employeesByCode, locations, hr) => {
    const emp = employeesByCode['DEMO0006'] // Kabir Singh, Sales Executive
    const loc = locations['Client HQ - Andheri']
    if (!emp || !loc) return
    const plan = [
        { offset: 3, status: 'Scheduled' },
        { offset: -2, status: 'Completed' },
    ]
    for (const p of plan) {
        const scheduledDate = daysFromNow(p.offset)
        const exists = await VisitSchedule.findOne({ employeeID: emp._id, clientLocationID: loc._id, scheduledDate })
        if (exists) continue
        const doc = { employeeID: emp._id, clientLocationID: loc._id, scheduledDate, priority: 'Medium', visitNotes: 'Quarterly business review.', assignedBy: hr?._id, status: p.status }
        if (p.status === 'Completed') {
            doc.checkIn = { time: scheduledDate, lat: loc.location.lat, lng: loc.location.lng, address: loc.address }
            const checkOutTime = new Date(scheduledDate); checkOutTime.setUTCHours(checkOutTime.getUTCHours() + 1)
            doc.checkOut = { time: checkOutTime, lat: loc.location.lat, lng: loc.location.lng, outcome: 'Successful meeting, next steps agreed.' }
            doc.durationMinutes = 60
            doc.verificationStatus = 'Verified'
        }
        await VisitSchedule.create(doc)
    }
}

// ── Notice ─────────────────────────────────────────────────────────────────────
const seedNotices = async (orgId, hr) => {
    const defs = [
        { title: 'Office Closed for Diwali', content: 'The office will remain closed on the Diwali holiday. Happy Diwali!', category: 'Holiday', isPinned: true },
        { title: 'New Payroll Reports Available', content: 'You can now access richer payroll and leave reports under the Reports section.', category: 'General' },
        { title: 'Quarterly Town Hall', content: 'Join us for the quarterly town hall next Friday at 4 PM.', category: 'Event' },
    ]
    for (const d of defs) {
        const exists = await Notice.findOne({ organizationID: orgId, title: d.title })
        if (exists) continue
        await Notice.create({
            title: d.title, content: d.content, audience: 'Organization', organizationID: orgId,
            createdby: hr?._id, creatorModel: 'HumanResources', category: d.category, isPinned: !!d.isPinned,
            status: 'Published', publishedAt: daysAgo(2),
        })
    }
}

// ── SalaryRevision ─────────────────────────────────────────────────────────────
const seedSalaryRevisions = async (orgId, employeesByCode, salarySets, hr) => {
    const plan = [
        { code: 'DEMO0003', status: 'Approved', hikePct: 10 },
        { code: 'DEMO0007', status: 'Pending', hikePct: 8 },
    ]
    const basic = salarySets['Basic']; const hra = salarySets['House Rent Allowance']
    if (!basic || !hra) return
    for (const p of plan) {
        const emp = employeesByCode[p.code]
        if (!emp) continue
        const salary = await Salary.findOne({ employee: emp._id }).sort({ createdAt: -1 })
        if (!salary) continue
        const oldCTC = salary.totalSalary
        const newCTC = Math.round(oldCTC * (1 + p.hikePct / 100))
        const effectiveFrom = daysFromNow(30)
        const exists = await SalaryRevision.findOne({ employee: emp._id, effectiveFrom })
        if (exists) continue
        const newBasic = Math.round(newCTC / 1.42) // reverse-approximate Basic given Basic+HRA(40%)+Conveyance
        const doc = {
            employee: emp._id, organizationID: orgId,
            oldSalarySets: salary.salarySets.map((s) => ({ set: s.set, value: s.value, amount: s.amount })),
            newSalarySets: [
                { set: basic._id, value: newBasic, amount: newBasic },
                { set: hra._id, value: 40, amount: Math.round(newBasic * 0.4) },
            ],
            oldCTC, oldTotalSalary: oldCTC, newCTC, newTotalSalary: newCTC,
            effectiveFrom, reason: `Annual increment (${p.hikePct}%).`,
            status: p.status, requestedBy: hr?._id, requestedByModel: 'HumanResources', requestedAt: daysAgo(3),
        }
        if (p.status === 'Approved') Object.assign(doc, { approvedBy: hr?._id, approvedByModel: 'HumanResources', approvedAt: daysAgo(1) })
        await SalaryRevision.create(doc)
    }
}

// ── Arrear ─────────────────────────────────────────────────────────────────────
const seedArrears = async (orgId, employeesByCode) => {
    const emp = employeesByCode['DEMO0004']
    if (!emp) return
    const now = new Date()
    const exists = await Arrear.findOne({ employee: emp._id, forMonth: now.getUTCMonth() + 1, forYear: now.getUTCFullYear(), reasonType: 'MANUAL' })
    if (exists) return
    await Arrear.create({
        employee: emp._id, organizationID: orgId, forMonth: now.getUTCMonth() + 1, forYear: now.getUTCFullYear(),
        arrearAmount: 1500, reasonType: 'MANUAL', reason: 'Late-approved leave adjustment for prior month.', status: 'PENDING', createdByModel: 'HumanResources',
    })
}

// ── IncentiveType + Incentive ──────────────────────────────────────────────────
const seedIncentives = async (orgId, employeesByCode, hr) => {
    const typeDefs = [
        { name: 'Performance Bonus', direction: 'credit', frequency: 'Monthly' },
        { name: 'Referral Bonus', direction: 'credit', frequency: 'Monthly' },
    ]
    const types = {}
    for (const d of typeDefs) {
        let doc = await IncentiveType.findOne({ organizationID: orgId, name: d.name })
        if (!doc) doc = await IncentiveType.create({ organizationID: orgId, ...d })
        types[d.name] = doc
    }
    const now = new Date()
    const plan = [
        { code: 'DEMO0006', type: 'Performance Bonus', amount: 5000 },
        { code: 'DEMO0002', type: 'Referral Bonus', amount: 10000 },
    ]
    for (const p of plan) {
        const emp = employeesByCode[p.code]
        const type = types[p.type]
        if (!emp || !type) continue
        const exists = await Incentive.findOne({ employee: emp._id, month: now.getUTCMonth() + 1, year: now.getUTCFullYear(), incentiveTypeName: type.name })
        if (exists) continue
        await Incentive.create({
            employee: emp._id, organizationID: orgId, month: now.getUTCMonth() + 1, year: now.getUTCFullYear(),
            amount: p.amount, incentiveTypeName: type.name, remarks: `${p.type} for this month.`,
            createdById: hr._id, createdByType: 'HR',  // required by the schema
        })
    }
}

// ── SalaryCalculation — mirrors each employee's already-seeded current Salary ─
const seedSalaryCalculations = async (orgId, employees) => {
    const now = new Date()
    const month = now.getUTCMonth() + 1; const year = now.getUTCFullYear()
    for (const emp of employees) {
        const exists = await SalaryCalculation.findOne({ employee: emp._id, month, year, organizationID: orgId })
        if (exists) continue
        const salary = await Salary.findOne({ employee: emp._id, month, year })
        if (!salary) continue

        const totalDaysInMonth = 30, weeklyOffs = 4, publicHolidays = 0, totalWorkingDays = totalDaysInMonth - weeklyOffs - publicHolidays
        const presentDays = totalWorkingDays, approvedLeaveDays = 0, absentDays = 0
        const perDaySalary = Math.round((salary.totalSalary / totalDaysInMonth) * 100) / 100
        const deduction = salary.deductions || 0
        const netPay = salary.netpay
        const finalPayableSalary = netPay

        await SalaryCalculation.create({
            employee: emp._id, organizationID: orgId, month, year,
            totalDaysInMonth, weeklyOffs, publicHolidays, totalWorkingDays,
            presentDays, approvedLeaveDays, absentDays,
            netPay, perDaySalary, deduction, overtimeHours: 0, overtimePay: 0, finalPayableSalary,
            grossSalary: salary.totalSalary, totalEarnings: salary.totalSalary, totalDeductions: deduction,
            salarySetsBreakdown: (salary.salarySets || []).map((s) => ({ set: s.set, amount: s.amount })),
            isLocked: false, isRevised: false, isHold: false,
        })
    }
}

// ── TaxDeclaration ─────────────────────────────────────────────────────────────
const seedTaxDeclarations = async (orgId, employeesByCode, hr) => {
    const plan = [
        { code: 'DEMO0002', status: 'Approved' },
        { code: 'DEMO0006', status: 'Submitted' },
    ]
    const fy = currentFY()
    for (const p of plan) {
        const emp = employeesByCode[p.code]
        if (!emp) continue
        const exists = await TaxDeclaration.findOne({ employee: emp._id, financialYear: fy })
        if (exists) continue
        const declarations = [
            { section: '80C', subCategory: 'PPF', declaredAmount: 50000, approvedAmount: p.status === 'Approved' ? 50000 : 0 },
            { section: '80D', subCategory: 'Health Insurance Premium', declaredAmount: 15000, approvedAmount: p.status === 'Approved' ? 15000 : 0 },
        ]
        await TaxDeclaration.create({
            employee: emp._id, organizationID: orgId, financialYear: fy, taxRegime: 'Old', declarations,
            totalDeclared: declarations.reduce((a, d) => a + d.declaredAmount, 0),
            totalApproved: p.status === 'Approved' ? declarations.reduce((a, d) => a + d.approvedAmount, 0) : 0,
            status: p.status, submittedAt: daysAgo(20),
            ...(p.status === 'Approved' ? { reviewedByName: hr ? `${hr.firstname} ${hr.lastname}` : '', reviewedAt: daysAgo(15) } : {}),
        })
    }
}

// ── TaxConfig (global to the tenant DB, one per financial year) ──────────────
const seedTaxConfig = async () => {
    const fy = currentFY()
    const exists = await TaxConfig.findOne({ financialYear: fy })
    if (exists) return
    await TaxConfig.create({
        financialYear: fy,
        slabs: {
            Old: [{ upTo: 250000, rate: 0, base: 0 }, { upTo: 500000, rate: 5, base: 0 }, { upTo: 1000000, rate: 20, base: 12500 }, { upTo: null, rate: 30, base: 112500 }],
            New: [{ upTo: 300000, rate: 0, base: 0 }, { upTo: 600000, rate: 5, base: 0 }, { upTo: 900000, rate: 10, base: 15000 }, { upTo: 1200000, rate: 15, base: 45000 }, { upTo: 1500000, rate: 20, base: 90000 }, { upTo: null, rate: 30, base: 150000 }],
        },
    })
}

// ── TDSChallan ─────────────────────────────────────────────────────────────────
const seedTDSChallan = async (orgId) => {
    const fy = currentFY()
    const exists = await TDSChallan.findOne({ organization: orgId, financialYear: fy, quarter: 'Q1' })
    if (exists) return
    await TDSChallan.create({
        organization: orgId, financialYear: fy, quarter: 'Q1', bsrCode: '0000001', challanDate: daysAgo(60),
        challanSerialNo: '00001', depositAmount: 45000, section: '192A', remarks: 'Q1 TDS on salary demo challan.',
    })
}

const run = async () => {
    if (!process.env.MONGODB_URI) { log('ERROR: MONGODB_URI is not set.'); process.exit(1) }
    await mongoose.connect(process.env.MONGODB_URI)
    log(`Connected to DB: ${mongoose.connection.name}`)

    const org = await resolveDemoOrg()
    if (!org) { log('ERROR: No demo organization found. Run scripts/seedDemoTenant.js first.'); await mongoose.connection.close(); process.exit(1) }
    log(`Target organization: "${org.name}" (${org._id})`)

    const employees = await Employee.find({ organizationID: org._id, empCode: { $regex: `^${EMP_PREFIX}` } })
    const employeesByCode = Object.fromEntries(employees.map((e) => [e.empCode.replace('/', ''), e]))  // existing rows may be 'DEMO/0001'
    const hr = await HumanResources.findOne({ email: 'hr@demo.hrms.local' })
    const salarySets = Object.fromEntries((await SalarySet.find({ organizationID: org._id })).map((s) => [s.name, s]))
    if (!employees.length) { log('ERROR: No demo employees found. Run scripts/seedDemoTenant.js first.'); await mongoose.connection.close(); process.exit(1) }

    await seedSeparationChain(org._id, employeesByCode, hr);          log('Resignation / exit checklist / FFS chain ready.')
    await seedProbations(org._id, employeesByCode, hr);               log('Probations ready.')
    await seedPolicies(org._id, hr);                                  log('Policies ready.')
    const locations = await seedClientLocations(org._id);             log('Client locations ready.')
    await seedVisitSchedules(org._id, employeesByCode, locations, hr); log('Visit schedules ready.')
    await seedNotices(org._id, hr);                                   log('Notices ready.')
    await seedSalaryRevisions(org._id, employeesByCode, salarySets, hr); log('Salary revisions ready.')
    await seedArrears(org._id, employeesByCode);                      log('Arrears ready.')
    await seedIncentives(org._id, employeesByCode, hr);                  log('Incentives ready.')
    await seedSalaryCalculations(org._id, employees);                 log('Salary calculations ready.')
    await seedTaxDeclarations(org._id, employeesByCode, hr);          log('Tax declarations ready.')
    await seedTaxConfig();                                            log('Tax config ready.')
    await seedTDSChallan(org._id);                                    log('TDS challan ready.')

    log('Lifecycle, policy & payroll seed (5 of 5) complete.')
    await mongoose.connection.close()
    process.exit(0)
}

run().catch(async (err) => {
    log('FATAL:', err?.message || err)
    try { await mongoose.connection.close() } catch { /* ignore */ }
    process.exit(1)
})
