// ─────────────────────────────────────────────────────────────────────────────
//  Demo Tenant Seeder — Appraisal & Letters/Documents (4 of 5)
//  scripts/seedDemoTenantAppraisalLetters.js
// ─────────────────────────────────────────────────────────────────────────────
//  PREREQUISITE: run scripts/seedDemoTenant.js first (Organization/Employees).
//
//  Adds: AppraisalTemplate, AppraisalCycle, Appraisal (one per demo employee,
//  a mix of workflow statuses), DocumentBrandProfile, LetterType (reused if one
//  already exists for the org, e.g. a system default — only created if none
//  found), Template (same reuse-first approach), IssuedLetter, EmployeeDocument,
//  and Organization.letterConfig. NO RESET, idempotent, notifications suppressed.
//
//  Note on Appraisal: this model is normally generated entirely server-side by
//  AppraisalCycle activation, and its score/increment fields are normally
//  computed only inside the real approve-appraisal flow (never by the schema
//  itself). Advanced fields for non-Draft statuses are seeded best-effort and
//  wrapped per-employee so one mismatch doesn't abort the whole run — check the
//  log for any "advanced fields skipped" warnings and inspect those rows.
//
//  USAGE: MONGODB_URI="mongodb://.../ems_tenant_demo" node scripts/seedDemoTenantAppraisalLetters.js
// ─────────────────────────────────────────────────────────────────────────────

import mongoose from 'mongoose'
import dotenv from 'dotenv'

import { Organization } from '../models/Organization.model.js'
import { Department } from '../models/Department.model.js'
import { Designation } from '../models/Designation.model.js'
import { Employee } from '../models/Employee.model.js'
import { HumanResources } from '../models/HR.model.js'
import { Salary } from '../models/Salary.model.js'
import { AppraisalTemplate } from '../models/AppraisalTemplate.model.js'
import { AppraisalCycle } from '../models/AppraisalCycle.model.js'
import { Appraisal } from '../models/Appraisal.model.js'
import { DocumentBrandProfile } from '../models/DocumentBrandProfile.model.js'
import { LetterType } from '../models/LetterType.model.js'
import { Template } from '../models/Template.model.js'
import { IssuedLetter } from '../models/IssuedLetter.model.js'
import { EmployeeDocument } from '../models/EmployeeDocument.model.js'

dotenv.config()

const TENANT_CODE = (process.env.DEMO_TENANT_CODE || 'DEMO').toUpperCase()
const EMP_PREFIX = 'DEMO'
const log = (...a) => console.log('[seedDemoTenantAppraisalLetters]', ...a)
const utcMidnight = (d) => { const x = new Date(d); x.setUTCHours(0, 0, 0, 0); return x }
const daysAgo = (n) => utcMidnight(new Date(Date.now() - n * 86400000))
const daysFromNow = (n) => utcMidnight(new Date(Date.now() + n * 86400000))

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

// ── AppraisalTemplate ─────────────────────────────────────────────────────────
const seedAppraisalTemplate = async (orgId, hr) => {
    const existing = await AppraisalTemplate.findOne({ organizationID: orgId, name: 'Annual Performance Template' })
    if (existing) return existing
    return AppraisalTemplate.create({
        organizationID: orgId, name: 'Annual Performance Template',
        description: 'Standard annual appraisal template for all roles.',
        criteria: [
            { name: 'Quality of Work', weightage: 40, maxScore: 5, description: 'Accuracy and craftsmanship of delivered work.' },
            { name: 'Ownership & Initiative', weightage: 30, maxScore: 5, description: 'Proactiveness and end-to-end ownership.' },
            { name: 'Collaboration', weightage: 30, maxScore: 5, description: 'Teamwork and cross-functional communication.' },
        ],
        incrementRules: [
            { minScore: 0, maxScore: 2.5, grade: 'C', incrementType: 'Percentage', incrementValue: 0 },
            { minScore: 2.5, maxScore: 4, grade: 'B', incrementType: 'Percentage', incrementValue: 8 },
            { minScore: 4, maxScore: 5, grade: 'A', incrementType: 'Percentage', incrementValue: 15 },
        ],
        ratingScale: { min: 1, max: 5 },
        isActive: true, createdBy: hr?._id, createdByModel: 'HumanResources', createdByName: hr ? `${hr.firstname} ${hr.lastname}` : '', createdByRole: 'HR',
    })
}

// ── AppraisalCycle ─────────────────────────────────────────────────────────────
const seedAppraisalCycle = async (orgId, template, hr) => {
    const existing = await AppraisalCycle.findOne({ organizationID: orgId, name: 'FY 2025-26 Annual Review' })
    if (existing) return existing
    const now = new Date()
    return AppraisalCycle.create({
        organizationID: orgId, name: 'FY 2025-26 Annual Review', templateID: template._id,
        periodType: 'Annual', periodStart: new Date(Date.UTC(now.getUTCFullYear(), 0, 1)), periodEnd: new Date(Date.UTC(now.getUTCFullYear(), 11, 31)),
        selfAssessmentDeadline: daysFromNow(14), managerReviewDeadline: daysFromNow(28), effectiveFrom: daysFromNow(30),
        status: 'Active', activatedAt: daysAgo(5),
        createdBy: hr?._id, createdByModel: 'HumanResources',
    })
}

// ── Appraisal — one per demo employee, mixed statuses ─────────────────────────
const KPI_SCORES_BASE = (template) => template.criteria.map((c) => ({
    criteriaName: c.name, description: c.description, weightage: c.weightage, maxScore: c.maxScore,
    selfScore: null, selfRemark: '', managerScore: null, managerRemark: '', hrAdjustedScore: null,
}))

const seedAppraisals = async (orgId, employees, template, cycle, manager) => {
    const plan = [
        { code: 'DEMO0002', status: 'Self-Pending' },
        { code: 'DEMO0003', status: 'Self-Pending' },
        { code: 'DEMO0004', status: 'Manager-Pending', selfScores: [4, 4, 3] },
        { code: 'DEMO0005', status: 'Manager-Pending', selfScores: [3, 4, 4] },
        { code: 'DEMO0006', status: 'HR-Pending', selfScores: [4, 5, 4], managerScores: [4, 4, 4] },
        { code: 'DEMO0007', status: 'HR-Pending', selfScores: [3, 3, 4], managerScores: [3, 3, 3] },
        { code: 'DEMO0008', status: 'Approved', selfScores: [5, 5, 4], managerScores: [5, 4, 5], grade: 'A' },
        { code: 'DEMO0009', status: 'Approved', selfScores: [3, 4, 3], managerScores: [3, 4, 3], grade: 'B' },
        { code: 'DEMO0001', status: 'Rejected', selfScores: [4, 3, 4], managerScores: [2, 2, 2] },
    ]
    for (const p of plan) {
        const emp = employees[p.code]
        if (!emp) continue
        const exists = await Appraisal.findOne({ employeeID: emp._id, appraisalCycleID: cycle._id })
        if (exists) continue

        const salary = await Salary.findOne({ employee: emp._id }).sort({ createdAt: -1 }).lean()
        const kpiScores = KPI_SCORES_BASE(template)
        if (p.selfScores) kpiScores.forEach((k, i) => { k.selfScore = p.selfScores[i]; k.selfRemark = 'Met expectations this cycle.' })
        if (p.managerScores) kpiScores.forEach((k, i) => { k.managerScore = p.managerScores[i]; k.managerRemark = 'Consistent contributor.' })

        const base = {
            employeeID: emp._id, organizationID: orgId, appraisalCycleID: cycle._id, templateID: template._id,
            employeeSnapshot: {
                empCode: emp.empCode, firstname: emp.firstname, lastname: emp.lastname,
                departmentID: emp.department, designationID: emp.designation,
                joiningDate: emp.joiningDate, reportingManagerID: manager?._id, gender: emp.gender || '',
            },
            salarySnapshot: salary ? { basicpay: salary.basicpay, netpay: salary.netpay, grossSalary: salary.totalSalary } : undefined,
            kpiScores, status: p.status, effectiveFrom: cycle.effectiveFrom,
        }

        if (p.status === 'Self-Pending') { await Appraisal.create(base); continue }

        // Advanced fields beyond this point are best-effort (see file header note).
        try {
            const enriched = { ...base }
            if (p.managerScores) {
                enriched.managerReview = { reviewerID: manager?._id, submittedAt: daysAgo(3), recommendation: p.status === 'Rejected' ? 'Reject' : 'Approve', remark: 'Overall solid performance this cycle.' }
            }
            if (p.status === 'Approved' || p.status === 'Rejected') {
                const avgSelf = p.selfScores.reduce((a, b) => a + b, 0) / p.selfScores.length
                const avgManager = p.managerScores.reduce((a, b) => a + b, 0) / p.managerScores.length
                enriched.selfRatingScore = Number(avgSelf.toFixed(2))
                enriched.managerRatingScore = Number(avgManager.toFixed(2))
                enriched.finalRatingScore = Number(avgManager.toFixed(2))
                if (p.status === 'Approved') {
                    enriched.finalGrade = p.grade
                    const rule = template.incrementRules.find((r) => r.grade === p.grade)
                    enriched.incrementType = rule?.incrementType || 'Percentage'
                    enriched.incrementValue = rule?.incrementValue || 0
                    enriched.approvedAt = daysAgo(1)
                    enriched.approvedByName = 'Neha Verma'
                    enriched.approvedByRole = 'HumanResources'
                } else {
                    enriched.rejectedAt = daysAgo(1)
                }
            }
            await Appraisal.create(enriched)
        } catch (err) {
            log(`WARNING: advanced fields skipped for ${p.code} (${err.message}) — creating with base fields only.`)
            base.status = p.selfScores ? (p.managerScores ? 'HR-Pending' : 'Manager-Pending') : 'Self-Pending'
            await Appraisal.create(base)
        }
    }
}

// ── DocumentBrandProfile ───────────────────────────────────────────────────────
const seedBrandProfile = async (orgId) => {
    const existing = await DocumentBrandProfile.findOne({ organizationID: orgId, isDefault: true })
    if (existing) return existing
    return DocumentBrandProfile.create({
        organizationID: orgId, name: 'Default Letterhead', description: 'Standard company letterhead.',
        isDefault: true, active: true,
        header: { mode: 'text', text: { line1: 'Demo HRMS Pvt. Ltd.', line2: 'Mumbai, India' } },
        footer: {}, page: { size: 'A4' }, addressBlock: { useOrgAddress: true },
    })
}

// ── LetterType — reuse first, create only if none usable exists ─────────────
const resolveOrCreateLetterType = async (orgId) => {
    let lt = await LetterType.findOne({ $or: [{ organizationID: orgId }, { organizationID: null, isSystemDefault: true }], active: true }).sort({ organizationID: -1 })
    if (lt) return lt
    return LetterType.create({ organizationID: orgId, key: 'demo_general_letter', label: 'General Letter', subjectType: 'employee', module: 'lifecycle' })
}

// ── Template — reuse first, create only if none usable exists ────────────────
const resolveOrCreateTemplate = async (orgId, letterType, brandProfile) => {
    let tpl = await Template.findOne({ $or: [{ organizationID: orgId }, { organizationID: null, isSystemDefault: true }], status: 'published' }).sort({ organizationID: -1 })
    if (tpl) return tpl
    return Template.create({
        organizationID: orgId, name: 'Demo General Letter Template', letterTypeID: letterType._id, brandProfileID: brandProfile._id,
        authoringMode: 'raw', content: '<p>Dear {{employeeName}},</p><p>This is a demo letter body.</p>',
        subject: 'Demo Letter', status: 'published', category: 'Custom',
    })
}

// ── IssuedLetter ───────────────────────────────────────────────────────────────
const seedIssuedLetters = async (orgId, employees, letterType, template, brandProfile, hr) => {
    const plan = [
        { code: 'DEMO0002', status: 'issued', ref: 'DEMO/OL/2025-26/0001' },
        { code: 'DEMO0006', status: 'materialized', ref: 'DEMO/OL/2025-26/0002' },
        { code: 'DEMO0001', status: 'issued', ref: 'DEMO/OL/2025-26/0003' },
    ]
    for (const p of plan) {
        const emp = employees[p.code]
        if (!emp) continue
        const exists = await IssuedLetter.findOne({ organizationID: orgId, referenceNumber: p.ref })
        if (exists) continue
        await IssuedLetter.create({
            letterTypeID: letterType._id, templateID: template._id, brandProfileID: brandProfile._id, organizationID: orgId,
            letterTypeKey: letterType.key, letterTypeLabel: letterType.label,
            subject: { kind: 'employee', employeeID: emp._id },
            referenceNumber: p.ref, renderedHtml: `<p>Dear ${emp.firstname},</p><p>This is a demo issued letter body.</p>`,
            status: p.status, filePath: p.status === 'materialized' ? `/uploads/letters/${p.ref.replace(/\//g, '-')}.pdf` : null,
            issuedAt: daysAgo(5), issuedByName: hr ? `${hr.firstname} ${hr.lastname}` : 'HR', issuedByRole: 'HumanResources',
        })
    }
}

// ── EmployeeDocument (fake-but-plausible fileUrl — see file header note) ─────
const seedEmployeeDocuments = async (orgId, employeesByCode, hr) => {
    const plan = [
        { code: 'DEMO0002', docType: 'Aadhaar', number: '2222-3333-4444', verified: true },
        { code: 'DEMO0002', docType: 'PAN', number: 'ABCDE1234F', verified: true },
        { code: 'DEMO0003', docType: 'Aadhaar', number: '5555-6666-7777', verified: false },
        { code: 'DEMO0001', docType: 'Aadhaar', number: '1111-2222-3333', verified: true },
        { code: 'DEMO0001', docType: 'PAN', number: 'AARVS1234K', verified: false },
    ]
    for (const p of plan) {
        const emp = employeesByCode[p.code]
        if (!emp) continue
        const exists = await EmployeeDocument.findOne({ employee: emp._id, docType: p.docType, number: p.number })
        if (exists) continue
        await EmployeeDocument.create({
            employee: emp._id, organizationID: orgId, docType: p.docType,
            fileUrl: `/uploads/employee-docs/${emp._id}/${p.docType.toLowerCase()}-demo.pdf`,
            title: `${p.docType} Card`, number: p.number,
            verified: p.verified, verifiedBy: p.verified ? hr?._id : null, verifiedByName: p.verified ? (hr ? `${hr.firstname} ${hr.lastname}` : '') : '',
            verifiedByRole: p.verified ? 'HumanResources' : null, verifiedAt: p.verified ? daysAgo(2) : null,
            uploadedByName: emp.firstname, uploadedByRole: 'Employee',
        })
    }
}

// ── Organization.letterConfig (embedded field, not a separate model) ─────────
const seedLetterConfig = async (orgId, brandProfile) => {
    await Organization.findByIdAndUpdate(orgId, {
        $set: {
            'letterConfig.defaultBrandProfileId': brandProfile._id,
            'letterConfig.defaultFooterNote': 'This is a system-generated document.',
            'letterConfig.allowEmployeeDownload': true,
            'letterConfig.referencePrefix': 'DEMO',
        },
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
    const manager = employeesByCode['DEMO0001']
    const hr = await HumanResources.findOne({ email: 'hr@demo.hrms.local' })
    if (!employees.length) { log('ERROR: No demo employees found. Run scripts/seedDemoTenant.js first.'); await mongoose.connection.close(); process.exit(1) }

    const template = await seedAppraisalTemplate(org._id, hr);        log('Appraisal template ready.')
    const cycle = await seedAppraisalCycle(org._id, template, hr);    log('Appraisal cycle ready.')
    await seedAppraisals(org._id, employeesByCode, template, cycle, manager); log('Appraisals ready.')

    const brandProfile = await seedBrandProfile(org._id);             log('Brand profile ready.')
    const letterType = await resolveOrCreateLetterType(org._id);      log(`Letter type ready (${letterType.key}).`)
    const template2 = await resolveOrCreateTemplate(org._id, letterType, brandProfile); log(`Document template ready (${template2.name}).`)
    await seedIssuedLetters(org._id, employeesByCode, letterType, template2, brandProfile, hr); log('Issued letters ready.')
    await seedEmployeeDocuments(org._id, employeesByCode, hr);        log('Employee documents ready.')
    await seedLetterConfig(org._id, brandProfile);                    log('Letter config ready.')

    log('Appraisal & letters seed (4 of 5) complete.')
    await mongoose.connection.close()
    process.exit(0)
}

run().catch(async (err) => {
    log('FATAL:', err?.message || err)
    try { await mongoose.connection.close() } catch { /* ignore */ }
    process.exit(1)
})
