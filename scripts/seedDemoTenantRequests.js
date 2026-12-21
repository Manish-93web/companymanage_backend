// ─────────────────────────────────────────────────────────────────────────────
//  Demo Tenant Seeder — Requests & Approvals (2 of 5) — scripts/seedDemoTenantRequests.js
// ─────────────────────────────────────────────────────────────────────────────
//  PREREQUISITE: run scripts/seedDemoTenant.js first (Organization/Employees/HR).
//
//  Adds: GenerateRequest, WFHODRequest, ReimbursementCategory, Reimbursement,
//  RegularizationRequest, ProfileUpdateRequest, CompOffRequest, Loan — each
//  with a realistic MIX of statuses so approval-inbox / history pages aren't
//  monotone. NO RESET, idempotent, notifications suppressed (no real HR/admin
//  request is fired by this script — direct Mongoose writes only).
//
//  USAGE: MONGODB_URI="mongodb://.../ems_tenant_demo" node scripts/seedDemoTenantRequests.js
// ─────────────────────────────────────────────────────────────────────────────

import mongoose from 'mongoose'
import dotenv from 'dotenv'

import { Organization } from '../models/Organization.model.js'
import { Employee } from '../models/Employee.model.js'
import { HumanResources } from '../models/HR.model.js'
import { GenerateRequest } from '../models/GenerateRequest.model.js'
import { WFHODRequest } from '../models/WFHODRequest.model.js'
import { ReimbursementCategory } from '../models/ReimbursementCategory.model.js'
import { Reimbursement } from '../models/Reimbursement.model.js'
import { RegularizationRequest } from '../models/RegularizationRequest.model.js'
import { ProfileUpdateRequest } from '../models/ProfileUpdateRequest.model.js'
import { CompOffRequest } from '../models/CompOffRequest.model.js'
import { Loan } from '../models/Loan.model.js'

dotenv.config()

const TENANT_CODE = (process.env.DEMO_TENANT_CODE || 'DEMO').toUpperCase()
const EMP_PREFIX = 'DEMO'
const log = (...a) => console.log('[seedDemoTenantRequests]', ...a)
const utcMidnight = (d) => { const x = new Date(d); x.setUTCHours(0, 0, 0, 0); return x }
const daysAgo = (n) => utcMidnight(new Date(Date.now() - n * 86400000))
const monthYearOf = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`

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

// ── GenerateRequest ───────────────────────────────────────────────────────────
const seedGenerateRequests = async (orgId, emps, hr) => {
    const defs = [
        { code: 'DEMO0002', title: 'New Laptop Request', content: 'Requesting a laptop upgrade — current one is 4 years old.', status: 'Pending' },
        { code: 'DEMO0006', title: 'Access Card Reissue', content: 'Lost my building access card, need a replacement.', status: 'Approved' },
        { code: 'DEMO0008', title: 'Parking Permit', content: 'Requesting a parking permit for the office lot.', status: 'Rejected' },
    ]
    for (const d of defs) {
        const emp = emps[d.code]
        if (!emp) continue
        const exists = await GenerateRequest.findOne({ requesttitle: d.title, requestconent: d.content, employee: emp._id })
        if (exists) continue
        const doc = { requesttitle: d.title, requestconent: d.content, employee: emp._id, organizationID: orgId, category: 'General', status: d.status }
        if (d.status !== 'Pending') Object.assign(doc, { approvedby: hr?._id, approvedByType: 'HumanResources', approvalDate: daysAgo(1), remark: d.status === 'Approved' ? 'Approved.' : 'Not applicable at this time.' })
        const created = await GenerateRequest.create(doc)
        await Employee.updateOne({ _id: emp._id }, { $addToSet: { generaterequest: created._id } })
    }
}

// ── WFHODRequest (distinct dates per employee to respect the partial unique index) ─
const seedWfhOd = async (orgId, emps, hr) => {
    const defs = [
        { code: 'DEMO0003', type: 'WFH', offset: 2, status: 'Pending' },
        { code: 'DEMO0004', type: 'OD', offset: 3, status: 'Approved', clientLocation: 'Client HQ, Andheri' },
        { code: 'DEMO0007', type: 'WFH', offset: 5, status: 'Rejected' },
        { code: 'DEMO0002', type: 'WFH', offset: 6, status: 'Approved' },
        { code: 'DEMO0002', type: 'WFH', offset: 1, status: 'Pending' },
        { code: 'DEMO0001', type: 'OD', offset: 9, status: 'Approved', clientLocation: 'Client HQ, Andheri' },
    ]
    for (const d of defs) {
        const emp = emps[d.code]
        if (!emp) continue
        const date = daysAgo(d.offset)
        const exists = await WFHODRequest.findOne({ employee: emp._id, date })
        if (exists) continue
        const doc = {
            employee: emp._id, date, requestType: d.type, reason: d.type === 'WFH' ? 'Home internet setup for focused work.' : 'Client site visit for project handover.',
            clientLocation: d.clientLocation || '', organizationID: orgId, status: d.status,
        }
        if (d.status !== 'Pending') Object.assign(doc, { approvedBy: hr?._id, approvedByType: 'HumanResources', approvedByName: hr ? `${hr.firstname} ${hr.lastname}` : '', approvedAt: daysAgo(d.offset - 1), remark: d.status === 'Approved' ? 'Approved.' : 'Please coordinate with your manager first.' })
        await WFHODRequest.create(doc)
    }
}

// ── ReimbursementCategory (created before Reimbursement, which validates by name) ─
const seedReimbursementCategories = async (orgId) => {
    const defs = [
        { name: 'Travel', description: 'Local and outstation travel expenses.', color: '#2563eb', isTaxable: false, ratePerKm: 8 },
        { name: 'Food', description: 'Client-meeting and travel meal expenses.', color: '#f59e0b', isTaxable: false },
        { name: 'Internet', description: 'Home broadband reimbursement for WFH days.', color: '#10b981', isTaxable: false },
    ]
    const map = {}
    for (const d of defs) {
        let doc = await ReimbursementCategory.findOne({ organizationID: orgId, name: d.name })
        if (!doc) doc = await ReimbursementCategory.create({ organizationID: orgId, isActive: true, includeInSalaryCalc: true, ...d })
        map[d.name] = doc
    }
    return map
}

// ── Reimbursement ─────────────────────────────────────────────────────────────
const seedReimbursements = async (orgId, emps, hr, categories) => {
    const defs = [
        { code: 'DEMO0002', category: 'Travel', title: 'Client visit — Pune', amount: 3200, status: 'Submitted' },
        { code: 'DEMO0003', category: 'Internet', title: 'March broadband bill', amount: 1200, status: 'Manager Approved', approvedAmount: 1200 },
        { code: 'DEMO0006', category: 'Food', title: 'Team lunch with prospect', amount: 1800, status: 'Settled', approvedAmount: 1800 },
        { code: 'DEMO0008', category: 'Travel', title: 'Cab fare — airport pickup', amount: 900, status: 'Rejected' },
        { code: 'DEMO0002', category: 'Internet', title: 'November broadband bill', amount: 999, status: 'Settled', approvedAmount: 999 },
        { code: 'DEMO0001', category: 'Food', title: 'Team offsite dinner', amount: 4200, status: 'Submitted' },
    ]
    for (const d of defs) {
        const emp = emps[d.code]
        const cat = categories[d.category]
        if (!emp || !cat) continue
        const exists = await Reimbursement.findOne({ employee: emp._id, title: d.title })
        if (exists) continue
        const doc = {
            employee: emp._id, organizationID: orgId, category: cat.name, title: d.title,
            amount: d.amount, description: `${d.title} — demo reimbursement claim.`, expenseDate: daysAgo(10),
            status: d.status, submittedAt: daysAgo(9),
        }
        if (d.status !== 'Submitted') {
            doc.approvedAmount = d.approvedAmount || 0
            doc.managerApprovedBy = emps['DEMO0001']?._id
            doc.managerApprovedByName = 'Aarav Sharma'
            doc.managerApprovedAt = daysAgo(8)
            doc.managerRemarks = d.status === 'Rejected' ? '' : 'Approved.'
        }
        if (d.status === 'Settled') {
            doc.hrApprovedBy = hr?._id; doc.hrApprovedByName = hr ? `${hr.firstname} ${hr.lastname}` : ''; doc.hrApprovedByRole = 'HR'; doc.hrApprovedAt = daysAgo(6); doc.hrRemarks = 'Settled in payroll.'
            const now = new Date(); doc.settledInMonth = now.getUTCMonth() + 1; doc.settledInYear = now.getUTCFullYear()
        }
        if (d.status === 'Rejected') {
            doc.rejectedByName = 'Aarav Sharma'; doc.rejectionReason = 'Missing valid receipt.'
        }
        await Reimbursement.create(doc)
    }
}

// ── RegularizationRequest ─────────────────────────────────────────────────────
const seedRegularizations = async (orgId, emps, hr) => {
    const defs = [
        { code: 'DEMO0004', offset: 4, type: 'Missing Check-out', status: 'Pending' },
        { code: 'DEMO0005', offset: 6, type: 'Missing Check-in', status: 'Approved' },
        { code: 'DEMO0009', offset: 8, type: 'Wrong Time', status: 'Rejected' },
        { code: 'DEMO0002', offset: 10, type: 'Missing Check-out', status: 'Approved' },
        { code: 'DEMO0001', offset: 12, type: 'Missing Check-in', status: 'Pending' },
    ]
    for (const d of defs) {
        const emp = emps[d.code]
        if (!emp) continue
        const date = daysAgo(d.offset)
        const exists = await RegularizationRequest.findOne({ employeeID: emp._id, date })
        if (exists) continue
        const doc = {
            employeeID: emp._id, organizationID: orgId, date, monthYear: monthYearOf(date),
            reason: 'Forgot to punch due to a client call running over.', requestType: d.type,
            requestedCheckIn: '09:15', requestedCheckOut: '18:30', requestedStatus: 'Present', status: d.status,
        }
        if (d.status !== 'Pending') Object.assign(doc, { approvedBy: hr?._id, approvedByType: 'HumanResources', approvedByName: hr ? `${hr.firstname} ${hr.lastname}` : '', remark: d.status === 'Approved' ? 'Approved.' : 'Insufficient justification.' })
        await RegularizationRequest.create(doc)
    }
}

// ── ProfileUpdateRequest ──────────────────────────────────────────────────────
const seedProfileUpdateRequests = async (orgId, emps, hr) => {
    const defs = [
        { code: 'DEMO0007', field: 'contactnumber', oldValue: '9000010007', newValue: '9123450007', status: 'Pending', target: 'HR' },
        { code: 'DEMO0009', field: 'personalEmail', oldValue: '', newValue: 'saanvi.personal@example.com', status: 'Approved', target: 'HR' },
    ]
    for (const d of defs) {
        const emp = emps[d.code]
        if (!emp) continue
        const exists = await ProfileUpdateRequest.findOne({ employeeID: emp._id, status: 'Pending' })
        if (exists && d.status === 'Pending') continue
        const doc = {
            employeeID: emp._id, organizationID: orgId,
            changes: { [d.field]: { oldValue: d.oldValue, newValue: d.newValue } },
            reason: 'Updating contact details.', approvalTarget: d.target, status: d.status,
        }
        if (d.status !== 'Pending') Object.assign(doc, { approvedBy: hr?._id, approvedByType: 'HumanResources', approvedAt: daysAgo(2), remark: 'Approved.' })
        await ProfileUpdateRequest.create(doc)
    }
}

// ── CompOffRequest (unique {employee, workedDate} — distinct dates per employee) ─
const seedCompOffRequests = async (orgId, emps, hr) => {
    const defs = [
        { code: 'DEMO0002', offset: 14, dayType: 'Weekly-Off', status: 'Pending' },
        { code: 'DEMO0006', offset: 21, dayType: 'Holiday', status: 'Approved' },
        { code: 'DEMO0001', offset: 28, dayType: 'Weekly-Off', status: 'Approved' },
    ]
    for (const d of defs) {
        const emp = emps[d.code]
        if (!emp) continue
        const workedDate = daysAgo(d.offset)
        const exists = await CompOffRequest.findOne({ employee: emp._id, workedDate })
        if (exists) continue
        const doc = { employee: emp._id, workedDate, dayType: d.dayType, compOffDays: 1.0, organizationID: orgId, status: d.status, remark: 'Worked on a scheduled off day to cover a client deadline.' }
        if (d.status === 'Approved') {
            doc.approvedBy = hr?._id; doc.approvedByType = 'HumanResources'; doc.approvedByName = hr ? `${hr.firstname} ${hr.lastname}` : ''
            doc.policyApplied = 'Comp-Off'
            const expiry = new Date(workedDate); expiry.setUTCDate(expiry.getUTCDate() + 90); doc.expiryDate = expiry
        }
        await CompOffRequest.create(doc)
    }
}

// ── Loan ───────────────────────────────────────────────────────────────────────
const buildLoan = (orgId, emp, { loanAmount, tenureMonths, status, paidInstallments = 0, createdByActor }) => {
    const emiAmount = Math.round(loanAmount / tenureMonths)
    const paidAmount = emiAmount * paidInstallments
    const remainingBalance = Math.max(loanAmount - paidAmount, 0)
    const now = new Date()
    return {
        employee: emp._id, organizationID: orgId,
        requestedAmount: loanAmount, approvedAmount: status === 'Pending' ? undefined : loanAmount,
        loanAmount, applicationDate: daysAgo(30), tenureMonths, emiAmount, interestRate: 0,
        paidAmount, paidInstallments, remainingBalance,
        startDate: { month: now.getUTCMonth() + 1, year: now.getUTCFullYear() },
        loanType: 'Loan', description: 'Personal loan — demo record.',
        status, applicationSource: 'HR',
        createdBy: createdByActor,
        ...(status !== 'Pending' ? { approvedBy: createdByActor, approvalDate: daysAgo(25) } : {}),
        ...(status === 'Rejected' ? { rejectionReason: 'Exceeds eligible loan cap for tenure.', rejectedBy: createdByActor, rejectionDate: daysAgo(20) } : {}),
    }
}

const seedLoans = async (orgId, emps, hr) => {
    const actor = hr ? { id: hr._id, name: `${hr.firstname} ${hr.lastname}`, role: 'HumanResources' } : { id: null, name: 'HR', role: 'HumanResources' }
    const defs = [
        { code: 'DEMO0004', loanAmount: 60000, tenureMonths: 12, status: 'Pending' },
        { code: 'DEMO0006', loanAmount: 40000, tenureMonths: 10, status: 'Approved' },
        { code: 'DEMO0008', loanAmount: 30000, tenureMonths: 6, status: 'Disbursed', paidInstallments: 2 },
        { code: 'DEMO0009', loanAmount: 20000, tenureMonths: 4, status: 'Rejected' },
        { code: 'DEMO0002', loanAmount: 50000, tenureMonths: 10, status: 'Disbursed', paidInstallments: 3 },
        { code: 'DEMO0001', loanAmount: 80000, tenureMonths: 12, status: 'Pending' },
    ]
    for (const d of defs) {
        const emp = emps[d.code]
        if (!emp) continue
        const exists = await Loan.countDocuments({ employee: emp._id, organizationID: orgId })
        if (exists) continue
        await Loan.create(buildLoan(orgId, emp, { ...d, createdByActor: actor }))
    }
}

const run = async () => {
    if (!process.env.MONGODB_URI) { log('ERROR: MONGODB_URI is not set.'); process.exit(1) }
    await mongoose.connect(process.env.MONGODB_URI)
    log(`Connected to DB: ${mongoose.connection.name}`)

    const org = await resolveDemoOrg()
    if (!org) { log('ERROR: No demo organization found. Run scripts/seedDemoTenant.js first.'); await mongoose.connection.close(); process.exit(1) }
    log(`Target organization: "${org.name}" (${org._id})`)

    const employees = await Employee.find({ organizationID: org._id, empCode: { $regex: `^${EMP_PREFIX}` } })
    const emps = Object.fromEntries(employees.map((e) => [e.empCode.replace('/', ''), e]))  // existing rows may be 'DEMO/0001'
    const hr = await HumanResources.findOne({ email: 'hr@demo.hrms.local' })
    if (!employees.length) { log('ERROR: No demo employees found. Run scripts/seedDemoTenant.js first.'); await mongoose.connection.close(); process.exit(1) }

    await seedGenerateRequests(org._id, emps, hr);        log('General requests ready.')
    await seedWfhOd(org._id, emps, hr);                   log('WFH/OD requests ready.')
    const categories = await seedReimbursementCategories(org._id); log('Reimbursement categories ready.')
    await seedReimbursements(org._id, emps, hr, categories); log('Reimbursements ready.')
    await seedRegularizations(org._id, emps, hr);         log('Regularization requests ready.')
    await seedProfileUpdateRequests(org._id, emps, hr);   log('Profile update requests ready.')
    await seedCompOffRequests(org._id, emps, hr);         log('Comp-off requests ready.')
    await seedLoans(org._id, emps, hr);                   log('Loans ready.')

    log('Requests & approvals seed (2 of 5) complete.')
    await mongoose.connection.close()
    process.exit(0)
}

run().catch(async (err) => {
    log('FATAL:', err?.message || err)
    try { await mongoose.connection.close() } catch { /* ignore */ }
    process.exit(1)
})
