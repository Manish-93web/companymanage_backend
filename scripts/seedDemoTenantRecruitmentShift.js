// ─────────────────────────────────────────────────────────────────────────────
//  Demo Tenant Seeder — Recruitment & Shift (3 of 5) — scripts/seedDemoTenantRecruitmentShift.js
// ─────────────────────────────────────────────────────────────────────────────
//  PREREQUISITE: run scripts/seedDemoTenant.js first (Organization/Employees).
//
//  Adds: Job, Candidate, JobApplication, Interview, Shift, EmployeeShift,
//  ShiftSchedule, ShiftPreference, ShiftSwapRequest, ShiftSwapGroup.
//  NO RESET, idempotent, notifications suppressed.
//
//  USAGE: MONGODB_URI="mongodb://.../ems_tenant_demo" node scripts/seedDemoTenantRecruitmentShift.js
// ─────────────────────────────────────────────────────────────────────────────

import mongoose from 'mongoose'
import dotenv from 'dotenv'

import { Organization } from '../models/Organization.model.js'
import { Department } from '../models/Department.model.js'
import { Designation } from '../models/Designation.model.js'
import { Employee } from '../models/Employee.model.js'
import { HumanResources } from '../models/HR.model.js'
import { Job } from '../models/Job.model.js'
import { Candidate } from '../models/Candidate.model.js'
import { JobApplication } from '../models/JobApplication.model.js'
import { Interview } from '../models/Interview.model.js'
import { Shift } from '../models/Shift.model.js'
import { EmployeeShift } from '../models/EmployeeShift.model.js'
import { ShiftSchedule } from '../models/ShiftSchedule.model.js'
import { ShiftPreference } from '../models/ShiftPreference.model.js'
import { ShiftSwapRequest } from '../models/ShiftSwapRequest.model.js'
import { ShiftSwapGroup } from '../models/ShiftSwapGroup.model.js'

dotenv.config()

const TENANT_CODE = (process.env.DEMO_TENANT_CODE || 'DEMO').toUpperCase()
const EMP_PREFIX = 'DEMO'
const log = (...a) => console.log('[seedDemoTenantRecruitmentShift]', ...a)
const utcMidnight = (d) => { const x = new Date(d); x.setUTCHours(0, 0, 0, 0); return x }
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

// ── Recruitment: Job ──────────────────────────────────────────────────────────
const seedJobs = async (orgId, depts, desigs, manager, hr) => {
    const defs = [
        { code: 'JOBDEMO001', title: 'Backend Engineer', dept: 'Engineering', desig: 'Software Engineer', status: 'published', openings: 2 },
        { code: 'JOBDEMO002', title: 'Sales Development Representative', dept: 'Sales', desig: 'Sales Executive', status: 'published', openings: 1 },
        { code: 'JOBDEMO003', title: 'HR Generalist', dept: 'HR & Admin', desig: 'HR Executive', status: 'draft', openings: 1 },
    ]
    const out = {}
    for (const d of defs) {
        let job = await Job.findOne({ organizationID: orgId, jobCode: d.code })
        if (!job) {
            job = await Job.create({
                organizationID: orgId, jobCode: d.code, title: d.title,
                location: 'Mumbai, India', employmentType: 'full_time', workMode: 'hybrid',
                description: `We are hiring a ${d.title} to join our growing team.`,
                responsibilities: ['Own end-to-end delivery of assigned features/accounts.', 'Collaborate cross-functionally with other teams.'],
                requirements: ['2+ years of relevant experience.', 'Strong communication skills.'],
                numberOfOpenings: d.openings,
                departmentID: depts[d.dept]?._id, designationID: desigs[d.desig]?._id,
                hiringManagerID: manager?._id, assignedRecruiterIDs: hr ? [hr._id] : [],
                status: d.status, visibility: 'public',
                createdBy: hr?._id, createdByType: 'HumanResources',
            })
        }
        out[d.code] = job
    }
    return out
}

// ── Recruitment: Candidate + JobApplication ──────────────────────────────────
const seedCandidatesAndApplications = async (orgId, jobs) => {
    const defs = [
        { job: 'JOBDEMO001', name: 'Rohan Malhotra', email: 'rohan.malhotra@example.com', mobile: '9811100001', status: 'shortlisted', experience: 3 },
        { job: 'JOBDEMO001', name: 'Priya Chawla', email: 'priya.chawla@example.com', mobile: '9811100002', status: 'interview', experience: 4 },
        { job: 'JOBDEMO001', name: 'Karan Bhatia', email: 'karan.bhatia@example.com', mobile: '9811100003', status: 'rejected', experience: 1 },
        { job: 'JOBDEMO002', name: 'Neha Kapoor', email: 'neha.kapoor@example.com', mobile: '9811100004', status: 'offer', experience: 2 },
        { job: 'JOBDEMO002', name: 'Arjun Rao', email: 'arjun.rao@example.com', mobile: '9811100005', status: 'applied', experience: 2 },
    ]
    const applications = {}
    for (const d of defs) {
        const job = jobs[d.job]
        if (!job) continue
        const candidate = await Candidate.findOneAndUpdate(
            { organizationID: orgId, email: d.email },
            { $setOnInsert: { organizationID: orgId, fullName: d.name, email: d.email, mobile: d.mobile, experience: d.experience, noticePeriod: '30 days', rating: 3 } },
            { upsert: true, new: true },
        )
        let app = await JobApplication.findOne({ job: job._id, candidateEmail: d.email })
        if (!app) {
            app = await JobApplication.create({
                job: job._id, organizationID: orgId, candidate: candidate._id,
                candidateName: d.name, candidateEmail: d.email, candidatePhone: d.mobile,
                experience: d.experience, expectedCtc: 600000, currentCtc: 450000,
                status: d.status, source: 'manual',
                timeline: [{ status: 'applied', note: 'Application submitted', changedAt: daysFromNow(-14) }],
            })
        }
        applications[d.email] = app
    }
    return applications
}

// ── Recruitment: Interview (for the one 'interview'-status application) ─────
const seedInterviews = async (orgId, applications, jobs, manager) => {
    const app = applications['priya.chawla@example.com']
    if (!app) return
    const exists = await Interview.findOne({ jobApplication: app._id, round: 1 })
    if (exists) return
    await Interview.create({
        jobApplication: app._id, job: app.job, organizationID: orgId,
        candidateName: app.candidateName, candidateEmail: app.candidateEmail,
        round: 1, roundName: 'Technical Round 1', scheduledAt: daysFromNow(2),
        durationMins: 60, mode: 'video', meetingLink: 'https://meet.demo.hrms.local/interview-1',
        interviewers: manager ? [{ interviewer: manager._id, interviewerType: 'Employee' }] : [],
        createdByType: 'HumanResources',
    })
}

// ── Shift ──────────────────────────────────────────────────────────────────────
const seedShifts = async (orgId) => {
    const defs = [
        { shiftName: 'General Shift', shiftCode: 'GEN', startTime: '09:00', endTime: '18:00', color: '#4CAF50' },
        { shiftName: 'Night Shift', shiftCode: 'NGT', startTime: '21:00', endTime: '06:00', color: '#3f51b5' },
    ]
    const out = {}
    for (const d of defs) {
        let shift = await Shift.findOne({ organizationID: orgId, shiftCode: d.shiftCode })
        if (!shift) shift = await Shift.create({ organizationID: orgId, daysOfWeek: [1, 2, 3, 4, 5, 6], graceMinutes: 15, isActive: true, ...d })
        out[d.shiftCode] = shift
    }
    return out
}

// ── EmployeeShift (all 9 demo employees on General Shift) ────────────────────
const seedEmployeeShifts = async (orgId, employees, shifts, hr) => {
    const general = shifts['GEN']
    if (!general) return
    for (const emp of employees) {
        const exists = await EmployeeShift.findOne({ employeeID: emp._id, isActive: true })
        if (exists) continue
        const doc = await EmployeeShift.create({
            employeeID: emp._id, organizationID: orgId, shiftID: general._id,
            assignmentType: 'Permanent', effectiveFrom: daysFromNow(-30), isActive: true,
            assignedBy: hr?._id, assignedByType: 'HumanResources', notes: 'Default demo shift assignment.',
        })
        await Employee.updateOne({ _id: emp._id }, { $set: { currentShiftID: doc.shiftID, shiftAssignmentType: 'Permanent' } })
    }
}

// ── ShiftSchedule (a week for two employees) ──────────────────────────────────
const seedShiftSchedules = async (orgId, employeesByCode, shifts, hr) => {
    const general = shifts['GEN']
    if (!general) return
    for (const code of ['DEMO0002', 'DEMO0003']) {
        const emp = employeesByCode[code]
        if (!emp) continue
        for (let i = -2; i <= 2; i++) {
            const date = daysFromNow(i)
            const dow = date.getUTCDay()
            if (dow === 0) continue // Sunday weekly-off
            const exists = await ShiftSchedule.findOne({ employeeID: emp._id, date })
            if (exists) continue
            await ShiftSchedule.create({
                employeeID: emp._id, organizationID: orgId, date, shiftID: general._id, type: 'Shift',
                status: i < 0 ? 'Completed' : 'Scheduled', createdBy: hr?._id, createdByType: 'HumanResources',
            })
        }
    }
}

// ── ShiftPreference ────────────────────────────────────────────────────────────
const seedShiftPreferences = async (orgId, employeesByCode, shifts) => {
    const ids = [shifts['GEN']?._id, shifts['NGT']?._id].filter(Boolean)
    for (const code of ['DEMO0004', 'DEMO0005']) {
        const emp = employeesByCode[code]
        if (!emp) continue
        await ShiftPreference.findOneAndUpdate(
            { employeeID: emp._id },
            { $set: { employeeID: emp._id, organizationID: orgId, preferredShiftIDs: ids, notes: 'Prefer day shift when possible.' } },
            { upsert: true },
        )
    }
}

// ── ShiftSwapRequest ───────────────────────────────────────────────────────────
const seedShiftSwapRequests = async (orgId, employeesByCode, shifts, hr) => {
    const requester = employeesByCode['DEMO0002']
    const peer = employeesByCode['DEMO0003']
    if (!requester || !peer) return
    const swapDate = daysFromNow(4)
    const exists = await ShiftSwapRequest.findOne({ requestedBy: requester._id, swapWithEmployee: peer._id, swapDate })
    if (exists) return
    await ShiftSwapRequest.create({
        requestedBy: requester._id, swapWithEmployee: peer._id, swapDate,
        requestedByShiftID: shifts['GEN']?._id, swapWithShiftID: shifts['GEN']?._id,
        organizationID: orgId, requesterReason: 'Need to swap for a personal appointment.',
        peerStatus: 'Approved', status: 'PeerApproved', peerRemark: 'No problem, happy to swap.', peerRespondedAt: new Date(),
    })
}

// ── ShiftSwapGroup (one already-executed bulk swap, historical record) ──────
const seedShiftSwapGroup = async (orgId, employeesByCode, shifts, hr) => {
    const shiftA = shifts['GEN']; const shiftB = shifts['NGT']
    if (!shiftA || !shiftB) return
    const effectiveDate = daysFromNow(-7)
    const exists = await ShiftSwapGroup.findOne({ organizationID: orgId, shiftAId: shiftA._id, shiftBId: shiftB._id, effectiveDate })
    if (exists) return
    await ShiftSwapGroup.create({
        organizationID: orgId, shiftAId: shiftA._id, shiftBId: shiftB._id, effectiveDate,
        reason: 'Temporary coverage swap for a project go-live week.', status: 'Applied',
        employeesFromA: [employeesByCode['DEMO0007']?._id].filter(Boolean),
        employeesFromB: [],
        createdBy: hr?._id, createdByType: 'HumanResources',
    })
}

const run = async () => {
    if (!process.env.MONGODB_URI) { log('ERROR: MONGODB_URI is not set.'); process.exit(1) }
    await mongoose.connect(process.env.MONGODB_URI)
    log(`Connected to DB: ${mongoose.connection.name}`)

    const org = await resolveDemoOrg()
    if (!org) { log('ERROR: No demo organization found. Run scripts/seedDemoTenant.js first.'); await mongoose.connection.close(); process.exit(1) }
    log(`Target organization: "${org.name}" (${org._id})`)

    const depts = Object.fromEntries((await Department.find({ organizationID: org._id }).lean()).map((d) => [d.name, d]))
    const desigs = Object.fromEntries((await Designation.find({ organizationID: org._id }).lean()).map((d) => [d.name, d]))
    const employees = await Employee.find({ organizationID: org._id, empCode: { $regex: `^${EMP_PREFIX}` } })
    const employeesByCode = Object.fromEntries(employees.map((e) => [e.empCode.replace('/', ''), e]))  // existing rows may be 'DEMO/0001'
    const manager = employeesByCode['DEMO0001']
    const hr = await HumanResources.findOne({ email: 'hr@demo.hrms.local' })
    if (!employees.length) { log('ERROR: No demo employees found. Run scripts/seedDemoTenant.js first.'); await mongoose.connection.close(); process.exit(1) }

    const jobs = await seedJobs(org._id, depts, desigs, manager, hr);            log('Jobs ready.')
    const applications = await seedCandidatesAndApplications(org._id, jobs);     log('Candidates & applications ready.')
    await seedInterviews(org._id, applications, jobs, manager);                  log('Interviews ready.')

    const shifts = await seedShifts(org._id);                                    log('Shifts ready.')
    await seedEmployeeShifts(org._id, employees, shifts, hr);                    log('Employee shift assignments ready.')
    await seedShiftSchedules(org._id, employeesByCode, shifts, hr);              log('Shift schedules ready.')
    await seedShiftPreferences(org._id, employeesByCode, shifts);                log('Shift preferences ready.')
    await seedShiftSwapRequests(org._id, employeesByCode, shifts, hr);           log('Shift swap requests ready.')
    await seedShiftSwapGroup(org._id, employeesByCode, shifts, hr);              log('Shift swap group ready.')

    log('Recruitment & shift seed (3 of 5) complete.')
    await mongoose.connection.close()
    process.exit(0)
}

run().catch(async (err) => {
    log('FATAL:', err?.message || err)
    try { await mongoose.connection.close() } catch { /* ignore */ }
    process.exit(1)
})
