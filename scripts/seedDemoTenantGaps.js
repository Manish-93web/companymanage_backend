// ─────────────────────────────────────────────────────────────────────────────
//  Demo Tenant Seeder — Gaps (6 of 6) — scripts/seedDemoTenantGaps.js
// ─────────────────────────────────────────────────────────────────────────────
//  PREREQUISITE: run scripts/seedDemoTenant.js (+ the other 5) first.
//
//  Fills the menus the first 5 seeders leave empty, so every role (Owner, HR,
//  Manager, Employee) sees populated pages:
//    Leave (mixed statuses, balances kept consistent), Goal, Kudos,
//    ContinuousFeedback (feedback + 1:1), PeerReview, PulseSurvey + PulseResponse,
//    PIP, Grievance, Asset + AssetAssignment, ApprovalDelegation, Form16Record,
//    StatutoryChallan, LocationTracking (today), TransferHistory,
//    NoticeAcknowledgment, PolicyAcknowledgment.
//  Also switches ON the demo org's module toggles that hide whole menus
//  (shifts, recruitment, visit tracking, grievance, assets, helpdesk,
//  executive insights) — DEMO ORG ONLY, no other org is touched.
//
//  Same properties as the other seeders: NO RESET, idempotent (every insert is
//  guarded by an existence check), notifications suppressed (direct Mongoose
//  writes only — no controller/notification code path runs).
//
//  USAGE: DEMO_ORG_ID=<orgId> node scripts/seedDemoTenantGaps.js
//         (or MONGODB_URI=<demo tenant db> + DEMO_TENANT_CODE, like the others)
// ─────────────────────────────────────────────────────────────────────────────

import mongoose from 'mongoose'
import dotenv from 'dotenv'

import { Organization } from '../models/Organization.model.js'
import { Employee } from '../models/Employee.model.js'
import { HumanResources } from '../models/HR.model.js'
import { LeaveType } from '../models/LeaveType.model.js'
import { Leave } from '../models/Leave.model.js'
import { Goal } from '../models/Goal.model.js'
import { Kudos } from '../models/Kudos.model.js'
import { ContinuousFeedback } from '../models/ContinuousFeedback.model.js'
import { PeerReview } from '../models/PeerReview.model.js'
import { Appraisal } from '../models/Appraisal.model.js'
import { PulseSurvey } from '../models/PulseSurvey.model.js'
import { PulseResponse } from '../models/PulseResponse.model.js'
import { PIP } from '../models/PIP.model.js'
import { Grievance } from '../models/Grievance.model.js'
import { Asset } from '../models/Asset.model.js'
import { AssetAssignment } from '../models/AssetAssignment.model.js'
import { ApprovalDelegation } from '../models/ApprovalDelegation.model.js'
import { Form16Record } from '../models/Form16Record.model.js'
import { StatutoryChallan } from '../models/StatutoryChallan.model.js'
import { LocationTracking } from '../models/LocationTracking.model.js'
import { ClientLocation } from '../models/ClientLocation.model.js'
import { TransferHistory } from '../models/TransferHistory.model.js'
import { Department } from '../models/Department.model.js'
import { Notice } from '../models/Notice.model.js'
import { NoticeAcknowledgment } from '../models/NoticeAcknowledgment.model.js'
import { Policy } from '../models/Policy.model.js'
import { PolicyAcknowledgment } from '../models/PolicyAcknowledgment.model.js'
import { Salary } from '../models/Salary.model.js'
import { SalaryCalculation } from '../models/SalaryCalculation.model.js'
import { Attendance } from '../models/Attendance.model.js'
import { GenerateRequest } from '../models/GenerateRequest.model.js'
import { WorkingHours } from '../models/WorkingHours.model.js'
import { IncentiveType } from '../models/IncentiveType.model.js'
import { Incentive } from '../models/Incentive.model.js'
import { JobApplication } from '../models/JobApplication.model.js'

dotenv.config()

const TENANT_CODE = (process.env.DEMO_TENANT_CODE || 'DEMO').toUpperCase()
const EMP_PREFIX = 'DEMO'
const log = (...a) => console.log('[seedDemoTenantGaps]', ...a)

const DAY = 24 * 60 * 60 * 1000
const utcMidnight = (d) => { const x = new Date(d); x.setUTCHours(0, 0, 0, 0); return x }
const daysFromToday = (n) => utcMidnight(new Date(Date.now() + n * DAY))
const fullName = (e) => [e.firstname, e.lastname].filter(Boolean).join(' ')

const resolveDemoOrg = async () => {
    // DEMO_ORG_ID pins the target org explicitly — needed when the demo org lives in a
    // SHARED database next to real orgs (see the same note in the other seeders).
    if (process.env.DEMO_ORG_ID) return Organization.findById(process.env.DEMO_ORG_ID)
    let org = await Organization.findOne({ tenantCode: TENANT_CODE })
    if (!org) org = await Organization.findOne({ isRootOrg: true })
    if (!org) {
        const count = await Organization.countDocuments()
        if (count === 1) org = await Organization.findOne()
    }
    return org
}

// ── Module toggles (demo org only) ───────────────────────────────────────────
const MODULES_ON = ['shiftsEnabled', 'recruitmentEnabled', 'visitTrackingEnabled', 'grievanceModuleEnabled', 'assetModuleEnabled', 'helpdeskModuleEnabled', 'executiveInsightsEnabled']
const enableModules = async (org) => {
    const set = {}
    for (const k of MODULES_ON) set[`featuresConfig.moduleToggles.${k}`] = true
    // Legacy mirror paths some older reads still consult.
    set.shiftsEnabled = true
    set['featuresConfig.visitTrackingEnabled'] = true
    set['featuresConfig.recruitmentEnabled'] = true
    await Organization.updateOne({ _id: org._id }, { $set: set })
}

// ── Leave — mixed statuses; Approved ones also move the employee's balance ───
const seedLeaves = async (orgId, emps, leaveTypes, hr) => {
    const lt = (name) => leaveTypes.find((t) => t.name === name) || leaveTypes[0]
    const plan = [
        { code: 'DEMO0002', type: 'Annual Leave', from: 6, to: 8, status: 'Pending', reason: 'Family function out of town.' },
        { code: 'DEMO0003', type: 'Sick Leave', from: 1, to: 1, status: 'Pending', reason: 'Fever, doctor advised rest.' },
        { code: 'DEMO0004', type: 'Casual Leave', from: 3, to: 3, status: 'Pending', reason: 'Personal errand.', half: 'First Half' },
        { code: 'DEMO0005', type: 'Annual Leave', from: -12, to: -10, status: 'Approved', reason: 'Vacation.' },
        { code: 'DEMO0006', type: 'Sick Leave', from: -5, to: -5, status: 'Approved', reason: 'Dental appointment.' },
        { code: 'DEMO0007', type: 'Casual Leave', from: -3, to: -3, status: 'Rejected', reason: 'Personal work.', remark: 'Quarter-end sales review that day.' },
        { code: 'DEMO0008', type: 'Annual Leave', from: 10, to: 12, status: 'Manager Approved', reason: 'Wedding in the family.' },
        { code: 'DEMO0001', type: 'Casual Leave', from: 4, to: 4, status: 'Pending', reason: 'Bank and home paperwork.' },
        { code: 'DEMO0009', type: 'Sick Leave', from: -20, to: -19, status: 'Approved', reason: 'Viral infection.' },
    ]
    const manager = emps.DEMO0001
    for (const p of plan) {
        const emp = emps[p.code]; const type = lt(p.type)
        if (!emp || !type) continue
        const startdate = daysFromToday(p.from); const enddate = daysFromToday(p.to)
        if (await Leave.findOne({ employee: emp._id, startdate, leaveType: type._id })) continue
        const days = p.half ? 0.5 : Math.round((enddate - startdate) / DAY) + 1
        const decided = ['Approved', 'Rejected', 'Manager Approved'].includes(p.status)
        const byHR = p.status === 'Approved'
        await Leave.create({
            employee: emp._id, organizationID: orgId, leaveType: type._id,
            startdate, enddate, title: `${type.name} request`, reason: p.reason,
            durationType: p.half ? 'Half Day' : (days > 1 ? 'Multiple Days' : 'Single Day'),
            ...(p.half ? { halfDaySession: p.half, isHalfDay: true } : {}),
            status: p.status,
            ...(decided ? {
                approvedby: byHR ? hr._id : manager?._id,
                approvedByType: byHR ? 'HumanResources' : 'Manager',
                approvedByName: byHR ? fullName(hr) : fullName(manager || {}),
            } : {}),
            ...(p.remark ? { remark: p.remark } : {}),
        })
        if (p.status === 'Approved') {
            await Employee.updateOne(
                { _id: emp._id, 'leaveBalance.leaveType': type._id },
                { $inc: { 'leaveBalance.$.taken': days, 'leaveBalance.$.balance': -days } }
            )
        }
    }
}

// ── Goals ────────────────────────────────────────────────────────────────────
const seedGoals = async (orgId, emps) => {
    const plan = [
        { code: 'DEMO0002', title: 'Ship the payments revamp', status: 'In-Progress', progress: 60, cat: 'Individual' },
        { code: 'DEMO0002', title: 'Mentor two junior engineers', status: 'In-Progress', progress: 40, cat: 'Development' },
        { code: 'DEMO0003', title: 'Reduce API p95 latency below 300 ms', status: 'In-Progress', progress: 35, cat: 'Individual' },
        { code: 'DEMO0004', title: 'Complete AWS associate certification', status: 'Not-Started', progress: 0, cat: 'Development' },
        { code: 'DEMO0005', title: 'Migrate CI to the new runners', status: 'Completed', progress: 100, cat: 'Team' },
        { code: 'DEMO0006', title: 'Close ₹25L of new business this quarter', status: 'In-Progress', progress: 72, cat: 'Individual', mt: 'Currency', target: 2500000, current: 1800000, unit: 'INR' },
        { code: 'DEMO0007', title: 'Onboard 15 new channel partners', status: 'In-Progress', progress: 47, cat: 'Individual', mt: 'Number', target: 15, current: 7, unit: 'partners' },
        { code: 'DEMO0008', title: 'Roll out the new onboarding checklist', status: 'Completed', progress: 100, cat: 'Organizational' },
        { code: 'DEMO0001', title: 'Grow the engineering team to 12', status: 'In-Progress', progress: 50, cat: 'Team', mt: 'Number', target: 12, current: 6, unit: 'people' },
    ]
    const mgr = emps.DEMO0001
    for (const p of plan) {
        const emp = emps[p.code]; if (!emp) continue
        if (await Goal.findOne({ employeeID: emp._id, title: p.title })) continue
        await Goal.create({
            employeeID: emp._id, organizationID: orgId, title: p.title, category: p.cat,
            description: `${p.title} — tracked as part of this year's plan.`,
            measurementType: p.mt || 'Percentage', targetValue: p.target ?? 100, currentValue: p.current ?? p.progress, unit: p.unit || '%',
            progress: p.progress, weightage: 25, status: p.status,
            startDate: daysFromToday(-60), dueDate: daysFromToday(60),
            createdBy: mgr?._id || emp._id, createdByModel: 'Employee', createdByName: fullName(mgr || emp), createdByRole: mgr ? 'Manager' : 'Employee',
        })
    }
}

// ── Kudos ────────────────────────────────────────────────────────────────────
const seedKudos = async (orgId, emps) => {
    const plan = [
        { from: 'DEMO0001', to: ['DEMO0002'], value: 'Ownership', msg: 'Huge thanks for staying late to get the release out cleanly!' },
        { from: 'DEMO0002', to: ['DEMO0003', 'DEMO0004'], value: 'Teamwork', msg: 'Great pairing on the latency fix — the dashboards look amazing.' },
        { from: 'DEMO0008', to: ['DEMO0009'], value: 'Customer First', msg: 'Thank you for handling every onboarding question so patiently.' },
        { from: 'DEMO0006', to: ['DEMO0007'], value: 'Excellence', msg: 'Brilliant demo with the new client today, they loved it.' },
        { from: 'DEMO0005', to: ['DEMO0001'], value: 'Leadership', msg: 'Thanks for shielding the team during the crunch week.' },
    ]
    for (const p of plan) {
        const from = emps[p.from]; const to = p.to.map((c) => emps[c]).filter(Boolean)
        if (!from || !to.length) continue
        if (await Kudos.findOne({ organizationID: orgId, fromID: from._id, message: p.msg })) continue
        await Kudos.create({ organizationID: orgId, fromID: from._id, fromName: fullName(from), toIDs: to.map((e) => e._id), toNames: to.map(fullName), message: p.msg, value: p.value })
    }
}

// ── Continuous feedback + 1:1s (manager → reports) ───────────────────────────
const seedFeedback = async (orgId, emps) => {
    const mgr = emps.DEMO0001; if (!mgr) return
    const plan = [
        { code: 'DEMO0002', type: 'Feedback', sentiment: 'Praise', title: 'Release ownership', content: 'You owned the release end to end and communicated risks early. Keep it up.' },
        { code: 'DEMO0003', type: 'Feedback', sentiment: 'Constructive', title: 'Code review turnaround', content: 'Reviews have been taking 2+ days. Aim to respond within the same working day.' },
        { code: 'DEMO0004', type: 'OneOnOne', title: 'Monthly 1:1', content: 'Discussed career goals and the AWS certification plan.', agenda: 'Career growth, certification, workload', actionItems: [{ text: 'Book the AWS exam slot', done: false }] },
        { code: 'DEMO0005', type: 'OneOnOne', title: 'Quarterly check-in', content: 'Reviewed CI migration outcomes and next quarter priorities.', agenda: 'CI migration retro, Q-next priorities', actionItems: [{ text: 'Write the CI migration retro doc', done: true }] },
    ]
    for (const p of plan) {
        const emp = emps[p.code]; if (!emp) continue
        if (await ContinuousFeedback.findOne({ employeeID: emp._id, authorID: mgr._id, title: p.title })) continue
        await ContinuousFeedback.create({
            type: p.type, employeeID: emp._id, organizationID: orgId,
            authorID: mgr._id, authorName: fullName(mgr), authorRole: 'Manager', authorModel: 'Employee',
            title: p.title, content: p.content, sentiment: p.sentiment || 'Neutral', visibility: 'Shared',
            ...(p.type === 'OneOnOne' ? { meetingDate: daysFromToday(-4), agenda: p.agenda, actionItems: p.actionItems } : {}),
        })
    }
}

// ── Peer reviews (on the seeded appraisals) ──────────────────────────────────
const seedPeerReviews = async (orgId, emps) => {
    const plan = [
        { subject: 'DEMO0002', reviewer: 'DEMO0005', status: 'Submitted', rating: 4 },
        { subject: 'DEMO0002', reviewer: 'DEMO0003', status: 'Invited' },
        { subject: 'DEMO0003', reviewer: 'DEMO0004', status: 'Submitted', rating: 3.5 },
        { subject: 'DEMO0006', reviewer: 'DEMO0007', status: 'Invited' },
    ]
    const mgr = emps.DEMO0001
    for (const p of plan) {
        const subject = emps[p.subject]; const reviewer = emps[p.reviewer]
        if (!subject || !reviewer) continue
        const appraisal = await Appraisal.findOne({ employeeID: subject._id }) || await Appraisal.findOne({ employee: subject._id })
        if (!appraisal) continue
        const cycleID = appraisal.appraisalCycleID || appraisal.cycleID || appraisal.appraisalCycle
        if (!cycleID) continue
        if (await PeerReview.findOne({ appraisalID: appraisal._id, reviewerID: reviewer._id })) continue
        await PeerReview.create({
            appraisalID: appraisal._id, employeeID: subject._id, organizationID: orgId, appraisalCycleID: cycleID,
            reviewerID: reviewer._id, reviewerName: fullName(reviewer), reviewerType: 'Peer',
            nominatedBy: mgr?._id || subject._id, nominatedByName: fullName(mgr || subject), nominatedByRole: mgr ? 'Manager' : 'Employee', nominatedByModel: 'Employee', nominatedAt: daysFromToday(-10),
            status: p.status,
            ...(p.status === 'Submitted' ? { ratingScore: p.rating, strengths: 'Reliable, helpful, and technically strong.', improvements: 'Could share context more proactively in standups.', overallRemark: 'A great teammate to work with.', submittedAt: daysFromToday(-3) } : {}),
        })
    }
}

// ── Pulse survey + responses ─────────────────────────────────────────────────
const seedPulse = async (orgId, emps, hr) => {
    const title = 'Monthly Team Pulse'
    let survey = await PulseSurvey.findOne({ organizationID: orgId, title })
    if (!survey) {
        survey = await PulseSurvey.create({
            organizationID: orgId, title, description: 'A 1-minute check-in on how the team is doing.',
            status: 'Active', startDate: daysFromToday(-7), endDate: daysFromToday(14),
            createdBy: hr._id, createdByModel: 'HumanResources', createdByName: fullName(hr),
            isENPS: true,
            questions: [
                { text: 'How happy are you at work this month?', type: 'Rating', required: true },
                { text: 'How likely are you to recommend this company as a place to work?', type: 'Scale', required: true, isENPSQuestion: true },
                { text: 'Do you have what you need to do your job well?', type: 'YesNo', required: true },
                { text: 'Anything we should start, stop, or continue?', type: 'Text', required: false },
            ],
        })
    }
    const answers = [
        ['DEMO0002', 4, 9, true, 'More async updates, fewer meetings.'],
        ['DEMO0003', 3, 7, true, ''],
        ['DEMO0005', 5, 10, true, 'Loving the new CI setup!'],
        ['DEMO0006', 4, 8, false, 'Need a better CRM.'],
        ['DEMO0008', 4, 9, true, ''],
    ]
    for (const [code, rating, enps, yes, text] of answers) {
        const emp = emps[code]; if (!emp) continue
        if (await PulseResponse.findOne({ surveyID: survey._id, employeeID: emp._id })) continue
        await PulseResponse.create({
            surveyID: survey._id, organizationID: orgId, employeeID: emp._id,
            answers: [
                { questionIndex: 0, value: rating }, { questionIndex: 1, value: enps },
                { questionIndex: 2, boolValue: yes }, { questionIndex: 3, text },
            ],
        })
    }
}

// ── PIP ──────────────────────────────────────────────────────────────────────
const seedPIP = async (orgId, emps, hr) => {
    const emp = emps.DEMO0007; const mgr = emps.DEMO0001
    if (!emp || await PIP.findOne({ employeeID: emp._id })) return
    await PIP.create({
        employeeID: emp._id, organizationID: orgId, managerID: mgr?._id, managerName: fullName(mgr || {}),
        title: 'Sales pipeline improvement plan', reason: 'Pipeline coverage has been below 2x target for two consecutive months.',
        startDate: daysFromToday(-15), endDate: daysFromToday(45), status: 'Active',
        objectives: [
            { title: 'Maintain 3x pipeline coverage', description: 'Weekly pipeline review with manager.' },
            { title: 'Log every client meeting in the CRM within 24h', description: 'Tracked in the weekly review.' },
        ],
        initiatedBy: hr._id, initiatedByName: fullName(hr), initiatedByRole: 'HR', initiatedByModel: 'HumanResources',
    })
}

// ── Grievances ───────────────────────────────────────────────────────────────
const seedGrievances = async (orgId, emps, hr) => {
    const plan = [
        { no: 'GRV-DEMO-0001', code: 'DEMO0003', cat: 'workplace_conduct', subject: 'Repeated meeting interruptions', priority: 'Medium', status: 'open' },
        { no: 'GRV-DEMO-0002', code: 'DEMO0006', cat: 'salary_payment', subject: 'Last month incentive not credited', priority: 'High', status: 'in_progress', assign: true },
        { no: 'GRV-DEMO-0003', code: 'DEMO0009', cat: 'workplace_conduct', subject: 'AC not working on 3rd floor', priority: 'Low', status: 'resolved', assign: true, resolved: true },
        // The two main demo logins (Manager Aarav, Employee Vivaan) get their own too, so
        // their "My Grievances" pages aren't empty.
        { no: 'GRV-DEMO-0004', code: 'DEMO0002', cat: 'salary_payment', subject: 'Reimbursement credited short by ₹200', priority: 'Medium', status: 'acknowledged', assign: true },
        { no: 'GRV-DEMO-0005', code: 'DEMO0001', cat: 'workplace_conduct', subject: 'Meeting rooms double-booked every Monday', priority: 'Low', status: 'open' },
    ]
    for (const p of plan) {
        const emp = emps[p.code]; if (!emp) continue
        if (await Grievance.findOne({ organizationID: orgId, grievanceNo: p.no })) continue
        const raisedAt = daysFromToday(-6)
        await Grievance.create({
            grievanceNo: p.no, organizationID: orgId,
            raisedBy: emp._id, raisedByModel: 'Employee', raisedForEmployee: emp._id, raisedByNameSnapshot: fullName(emp),
            departmentIDSnapshot: emp.department || null,
            categoryCode: p.cat, subject: p.subject, description: `${p.subject}. Raising this so it can be looked into.`,
            priority: p.priority, status: p.status,
            respondDueAt: new Date(raisedAt.getTime() + DAY), resolveDueAt: new Date(raisedAt.getTime() + 5 * DAY),
            ...(p.assign ? { assignedTo: hr._id, assignedToModel: 'HumanResources', assignedAt: daysFromToday(-5), firstRespondedAt: daysFromToday(-5) } : {}),
            ...(p.resolved ? { resolutionCode: 'resolved', resolutionNote: 'Facilities fixed the AC unit.', resolvedAt: daysFromToday(-2), resolvedBy: hr._id, resolvedByModel: 'HumanResources' } : {}),
        })
    }
}

// ── Assets + assignments ─────────────────────────────────────────────────────
const seedAssets = async (orgId, emps, hr) => {
    const plan = [
        { code: 'DEMO-IT-0001', cat: 'it_equipment', name: 'MacBook Pro 14"', make: 'Apple', model: 'M3 Pro', serial: 'C02DEMO0001', cost: 199900, to: 'DEMO0002' },
        { code: 'DEMO-IT-0002', cat: 'it_equipment', name: 'Dell Latitude 7440', make: 'Dell', model: '7440', serial: 'DLDEMO0002', cost: 112000, to: 'DEMO0003' },
        { code: 'DEMO-IT-0003', cat: 'it_equipment', name: 'Dell Latitude 7440', make: 'Dell', model: '7440', serial: 'DLDEMO0003', cost: 112000, to: 'DEMO0006' },
        { code: 'DEMO-MB-0001', cat: 'mobile_device', name: 'iPhone 15', make: 'Apple', model: 'iPhone 15', serial: 'IPDEMO0001', cost: 79900, to: 'DEMO0006' },
        { code: 'DEMO-IT-0004', cat: 'it_equipment', name: 'ThinkPad T14', make: 'Lenovo', model: 'T14 Gen 4', serial: 'LNDEMO0004', cost: 98000 },
        { code: 'DEMO-FN-0001', cat: 'furniture', name: 'Ergonomic Chair', make: 'Featherlite', model: 'Astra', serial: 'FLDEMO0001', cost: 18500 },
        { code: 'DEMO-IT-0005', cat: 'it_equipment', name: 'MacBook Air 13"', make: 'Apple', model: 'M3', serial: 'C02DEMO0005', cost: 114900, to: 'DEMO0001' },
        { code: 'DEMO-MB-0002', cat: 'mobile_device', name: 'Company SIM (Jio)', make: 'Jio', model: 'Postpaid', serial: 'SIMDEMO0002', cost: 0, to: 'DEMO0001' },
    ]
    for (const p of plan) {
        let asset = await Asset.findOne({ organizationID: orgId, assetCode: p.code })
        if (asset) continue
        asset = await Asset.create({
            assetCode: p.code, organizationID: orgId, categoryCode: p.cat, name: p.name,
            make: p.make, model: p.model, serialNumber: p.serial, purchaseCost: p.cost,
            purchaseDate: daysFromToday(-200), warrantyExpiryDate: daysFromToday(530), status: 'in_stock',
        })
        const emp = p.to && emps[p.to]
        if (!emp) continue
        const assignment = await AssetAssignment.create({
            assetID: asset._id, employeeID: emp._id, organizationID: orgId,
            issuedAt: daysFromToday(-180), issuedBy: hr._id, issuedByModel: 'HumanResources',
            issueCondition: 'new', status: 'acknowledged', acknowledgedAt: daysFromToday(-179), acknowledgementMethod: 'portal',
        })
        await Asset.updateOne({ _id: asset._id }, { $set: { status: 'assigned', assignedTo: emp._id, currentAssignmentID: assignment._id } })
    }
}

// ── Approval delegation (manager away → senior engineer covers) ──────────────
const seedDelegation = async (orgId, emps) => {
    const from = emps.DEMO0001; const to = emps.DEMO0002
    if (!from || !to || await ApprovalDelegation.findOne({ delegatorID: from._id, delegateeID: to._id })) return
    await ApprovalDelegation.create({ delegatorID: from._id, delegateeID: to._id, delegationTypes: ['LEAVE', 'WFH'], startDate: daysFromToday(4), endDate: daysFromToday(8), organizationID: orgId, reason: 'Manager on leave — Vivaan covers approvals.' })
}

// ── Form 16 (previous financial year) ────────────────────────────────────────
const seedForm16 = async (orgId, employees, hr) => {
    const now = new Date(); const fyStart = now.getUTCMonth() >= 3 ? now.getUTCFullYear() - 1 : now.getUTCFullYear() - 2
    const fy = `${fyStart}-${String(fyStart + 1).slice(-2)}`
    for (const [i, emp] of employees.entries()) {
        if (await Form16Record.findOne({ employee: emp._id, financialYear: fy })) continue
        const done = i % 2 === 0
        await Form16Record.create({
            employee: emp._id, organizationID: orgId, financialYear: fy,
            status: done ? 'part-b-ready' : 'pending',
            ...(done ? { partBGeneratedAt: daysFromToday(-30), partBGeneratedBy: hr._id } : {}),
        })
    }
}

// ── Statutory challans (last 2 months, PF + PT) ──────────────────────────────
const seedChallans = async (orgId) => {
    const now = new Date()
    for (const back of [1, 2]) {
        const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1))
        const month = d.getUTCMonth() + 1; const year = d.getUTCFullYear()
        for (const [stream, amount] of [['PF', 32400], ['PT', 1800]]) {
            if (await StatutoryChallan.findOne({ organizationID: orgId, stream, month, year })) continue
            await StatutoryChallan.create({ organizationID: orgId, stream, month, year, amountPaid: amount, paymentDate: new Date(Date.UTC(year, month, 12)), challanNumber: `${stream}-${year}${String(month).padStart(2, '0')}-DEMO` })
        }
    }
}

// ── Live tracking breadcrumbs (today, field sales) ───────────────────────────
const seedTracking = async (orgId, emps) => {
    const sessionDate = utcMidnight(new Date())
    const loc = await ClientLocation.findOne({ organizationID: orgId })
    const base = { DEMO0006: [19.0760, 72.8777], DEMO0007: [19.1136, 72.8697] }   // Mumbai
    for (const [code, [lat0, lng0]] of Object.entries(base)) {
        const emp = emps[code]; if (!emp) continue
        if (await LocationTracking.findOne({ employeeID: emp._id, sessionDate })) continue
        const start = new Date(); start.setUTCHours(4, 0, 0, 0)   // ~09:30 IST
        const rows = []
        for (let i = 0; i < 8; i++) {
            rows.push({
                employeeID: emp._id, organizationID: orgId, sessionDate,
                lat: lat0 + i * 0.0021, lng: lng0 + i * 0.0017, accuracy: 12, speed: i ? 6 : 0, heading: 45,
                source: 'rest', clientLocationID: i === 7 ? loc?._id || null : null,
                timestamp: new Date(start.getTime() + i * 20 * 60 * 1000),
            })
        }
        await LocationTracking.insertMany(rows)
    }
}

// ── Transfer history (internal department move) ──────────────────────────────
const seedTransfer = async (orgId, emps, hr) => {
    const emp = emps.DEMO0009; if (!emp || await TransferHistory.findOne({ employee: emp._id })) return
    const from = await Department.findOne({ organizationID: orgId, name: 'Sales' })
    const to = await Department.findOne({ organizationID: orgId, name: 'HR & Admin' })
    await TransferHistory.create({
        employee: emp._id, fromOrganizationID: orgId, toOrganizationID: orgId,
        fromDepartment: from?._id || null, toDepartment: to?._id || emp.department || null,
        fromDesignation: emp.designation || null, toDesignation: emp.designation || null,
        transferDate: daysFromToday(-90), effectiveDate: daysFromToday(-90),
        transferredBy: hr._id, transferredByType: 'HumanResources',
        salaryAction: 'clone', reportingManagerAction: 'keep', transferType: 'Lateral',
        reason: 'Moved to HR & Admin to lead onboarding operations.', status: 'Completed',
    })
}

// ── Notice + policy acknowledgments ──────────────────────────────────────────
const seedAcks = async (orgId, employees) => {
    const notices = await Notice.find({ organizationID: orgId })
    for (const n of notices) {
        for (const emp of employees.slice(0, 5)) {
            if (await NoticeAcknowledgment.findOne({ noticeID: n._id, employeeID: emp._id })) continue
            await NoticeAcknowledgment.create({ noticeID: n._id, employeeID: emp._id, organizationID: orgId, acknowledgedAt: daysFromToday(-1) })
        }
    }
    const policies = await Policy.find({ organizationID: orgId })
    for (const p of policies) {
        for (const [i, emp] of employees.entries()) {
            if (await PolicyAcknowledgment.findOne({ policy: p._id, employee: emp._id, version: p.version })) continue
            const acked = i < 6
            await PolicyAcknowledgment.create({ policy: p._id, employee: emp._id, version: p.version, cycle: 1, organizationID: orgId, status: acked ? 'acknowledged' : 'pending', ...(acked ? { acknowledgedAt: daysFromToday(-2) } : {}) })
        }
    }
}

// ── Payroll history — previous 3 months ──────────────────────────────────────
// seedDemoTenant / LifecyclePolicyPayroll only create the CURRENT month's Salary +
// SalaryCalculation, but the Salary Calculation page opens on the PREVIOUS month and the
// salary / income-tax reports look back over the financial year — so they all looked
// empty. Mirrors each employee's current-month Salary into the 3 prior months (Paid) and
// builds the matching SalaryCalculation the same way LifecyclePolicyPayroll does.
const seedPayrollHistory = async (orgId, employees) => {
    const now = new Date()
    const cur = { month: now.getUTCMonth() + 1, year: now.getUTCFullYear() }
    for (const emp of employees) {
        const base = await Salary.findOne({ employee: emp._id, organizationID: orgId, ...cur }).lean()
        if (!base) continue
        for (const back of [1, 2, 3]) {
            const d = new Date(Date.UTC(cur.year, cur.month - 1 - back, 1))
            const month = d.getUTCMonth() + 1; const year = d.getUTCFullYear()
            if (!(await Salary.findOne({ employee: emp._id, organizationID: orgId, month, year }))) {
                const { _id, createdAt, updatedAt, __v, ...rest } = base
                await Salary.create({ ...rest, month, year, status: 'Paid' })
            }
            if (await SalaryCalculation.findOne({ employee: emp._id, organizationID: orgId, month, year })) continue
            const totalDaysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
            const weeklyOffs = Array.from({ length: totalDaysInMonth }, (_, i) => new Date(Date.UTC(year, month - 1, i + 1)).getUTCDay()).filter((w) => w === 0 || w === 6).length
            const totalWorkingDays = totalDaysInMonth - weeklyOffs
            const deduction = base.deductions || 0
            await SalaryCalculation.create({
                employee: emp._id, organizationID: orgId, month, year,
                totalDaysInMonth, weeklyOffs, publicHolidays: 0, totalWorkingDays,
                presentDays: totalWorkingDays, approvedLeaveDays: 0, absentDays: 0,
                netPay: base.netpay, perDaySalary: Math.round((base.totalSalary / totalDaysInMonth) * 100) / 100,
                deduction, overtimeHours: 0, overtimePay: 0, finalPayableSalary: base.netpay,
                grossSalary: base.totalSalary, totalEarnings: base.totalSalary, totalDeductions: deduction,
                salarySetsBreakdown: (base.salarySets || []).map((s) => ({ set: s.set, amount: s.amount })),
                isLocked: true, isRevised: false, isHold: false,
            })
        }
    }
}

// ── Attendance history — weekdays over the last ~60 days ─────────────────────
// The base seeder only writes the last 7 days, so monthly attendance reports and the
// heatmap had nothing for the previous month. Same record shape as seedDemoTenant.
const seedAttendanceHistory = async (orgId, employees) => {
    for (let offset = 8; offset <= 62; offset++) {
        const date = daysFromToday(-offset)
        const dow = date.getUTCDay(); if (dow === 0 || dow === 6) continue
        for (const [i, emp] of employees.entries()) {
            if ((offset * 7 + i * 3) % 17 === 0) continue          // deterministic ~6% absences
            if (await Attendance.findOne({ employee: emp._id, date })) continue
            const late = (offset + i) % 9 === 0
            const checkIn = new Date(date); checkIn.setUTCHours(late ? 4 : 3, late ? 25 : 30 + ((offset + i) % 25), 0, 0)   // ~09:00–10:00 IST
            const checkOut = new Date(date); checkOut.setUTCHours(12 + ((offset + i) % 2), (offset * 11 + i) % 60, 0, 0)  // ~17:30–19:30 IST
            await Attendance.create({
                employee: emp._id, organizationID: orgId, date,
                logs: [{ checkIn, checkOut, checkInStatus: 'On-site', checkOutStatus: 'On-site' }],
                approvalDetails: { status: 'Approved' },
            })
        }
    }
}

// ── Device change requests (Device Requests page) ────────────────────────────
// Same shape HandleRequestDeviceChange writes: requesttitle from DEVICE_REQUEST_TITLES,
// category 'Device'.
const seedDeviceRequests = async (orgId, emps) => {
    const plan = [
        { code: 'DEMO0003', status: 'Pending', content: 'New phone after the old one was damaged — Pixel 8 (Android 15).' },
        { code: 'DEMO0007', status: 'Pending', content: 'Switched to a company-issued iPhone 15 (iOS 18).' },
        { code: 'DEMO0005', status: 'Approved', content: 'Replaced personal phone — Samsung S23 (Android 15).' },
    ]
    for (const p of plan) {
        const emp = emps[p.code]; if (!emp) continue
        if (await GenerateRequest.findOne({ employee: emp._id, category: 'Device', requestconent: p.content })) continue
        await GenerateRequest.create({
            requesttitle: 'Device Change Request', category: 'Device', requestconent: p.content,
            employee: emp._id, department: emp.department || undefined, organizationID: orgId, status: p.status,
            ...(p.status !== 'Pending' ? { approvalDate: daysFromToday(-2) } : {}),
        })
    }
}

// ── Attendance awaiting approval (Attendance Approvals page) ─────────────────
// Turns on the demo org's attendance-approval setting (which also reveals the Manager's
// "Attd Approvals" menu) and adds a few Pending records on weekdays that had none.
const seedPendingAttendance = async (orgId, employees) => {
    await WorkingHours.updateMany({ organizationID: orgId }, { $set: { attendanceApprovalEnabled: true } })
    if (await Attendance.countDocuments({ organizationID: orgId, 'approvalDetails.status': 'Pending' }) >= 3) return
    let added = 0
    for (let offset = 1; offset <= 14 && added < 4; offset++) {
        const date = daysFromToday(-offset)
        const dow = date.getUTCDay(); if (dow === 0 || dow === 6) continue
        for (const emp of employees) {
            if (added >= 4) break
            if (await Attendance.findOne({ employee: emp._id, date })) continue
            const checkIn = new Date(date); checkIn.setUTCHours(3, 50, 0, 0)
            const checkOut = new Date(date); checkOut.setUTCHours(12, 40, 0, 0)
            await Attendance.create({
                employee: emp._id, organizationID: orgId, date,
                logs: [{ checkIn, checkOut, checkInStatus: 'Remote', checkOutStatus: 'Remote' }],
                approvalDetails: { status: 'Pending' },
            })
            added++
        }
    }
}

// ── Daily incentive log entries (current month) ──────────────────────────────
const seedDailyIncentives = async (orgId, emps, hr) => {
    let type = await IncentiveType.findOne({ organizationID: orgId, name: 'Field Visit Allowance' })
    if (!type) type = await IncentiveType.create({ organizationID: orgId, name: 'Field Visit Allowance', description: 'Paid per client visit day.', frequency: 'Daily', dailyCalcMode: 'Manual', isActive: true })
    const now = new Date(); const month = now.getUTCMonth() + 1; const year = now.getUTCFullYear()
    const plan = [['DEMO0006', 2, 500], ['DEMO0006', 5, 500], ['DEMO0007', 3, 500], ['DEMO0007', 8, 750]]
    for (const [code, back, amount] of plan) {
        const emp = emps[code]; if (!emp) continue
        const date = daysFromToday(-back)
        if (date.getUTCMonth() + 1 !== month) continue
        if (await Incentive.findOne({ employee: emp._id, date, incentiveTypeName: type.name })) continue
        await Incentive.create({
            employee: emp._id, organizationID: orgId, month, year, date, amount,
            incentiveTypeName: type.name, remarks: 'Client visit day.',
            createdById: hr._id, createdByType: 'HR',
        })
    }
}

// ── Referrals — "Refer a Candidate" history for the two main logins ──────────
// Tags two already-seeded applicants as referred by Vivaan / Aarav (only if they
// have no referrer yet), rather than inventing extra candidates.
const seedReferrals = async (orgId, emps) => {
    for (const code of ['DEMO0002', 'DEMO0001']) {
        const emp = emps[code]; if (!emp) continue
        if (await JobApplication.findOne({ organizationID: orgId, referredByEmployeeID: emp._id })) continue
        const app = await JobApplication.findOne({ organizationID: orgId, referredByEmployeeID: null })
        if (!app) return
        await JobApplication.updateOne({ _id: app._id }, { $set: { referredByEmployeeID: emp._id, source: 'referral' } })
    }
}

const run = async () => {
    if (!process.env.MONGODB_URI) { log('ERROR: MONGODB_URI is not set.'); process.exit(1) }
    await mongoose.connect(process.env.MONGODB_URI)
    log(`Connected to DB: ${mongoose.connection.name}`)
    const org = await resolveDemoOrg()
    if (!org) { log('ERROR: demo organization not found.'); process.exit(1) }
    log(`Target organization: "${org.name}" (${org._id})`)

    const employees = await Employee.find({ organizationID: org._id, empCode: { $regex: `^${EMP_PREFIX}` } }).sort({ empCode: 1 })
    const emps = Object.fromEntries(employees.map((e) => [e.empCode.replace('/', ''), e]))   // existing rows may be 'DEMO/0001'
    const hr = await HumanResources.findOne({ email: 'hr@demo.hrms.local' })
    const leaveTypes = await LeaveType.find({ organizationID: org._id })
    if (!employees.length || !hr) { log('ERROR: run seedDemoTenant.js first (employees / HR staff missing).'); process.exit(1) }
    log(`Found ${employees.length} demo employees, ${leaveTypes.length} leave types.`)

    // Each step is isolated so one schema mismatch doesn't block the rest.
    const steps = [
        ['Module toggles enabled (demo org only)', () => enableModules(org)],
        ['Leaves', () => seedLeaves(org._id, emps, leaveTypes, hr)],
        ['Goals', () => seedGoals(org._id, emps)],
        ['Kudos', () => seedKudos(org._id, emps)],
        ['Feedback & 1:1s', () => seedFeedback(org._id, emps)],
        ['Peer reviews', () => seedPeerReviews(org._id, emps)],
        ['Pulse survey & responses', () => seedPulse(org._id, emps, hr)],
        ['PIP', () => seedPIP(org._id, emps, hr)],
        ['Grievances', () => seedGrievances(org._id, emps, hr)],
        ['Assets & assignments', () => seedAssets(org._id, emps, hr)],
        ['Approval delegation', () => seedDelegation(org._id, emps)],
        ['Form 16 records', () => seedForm16(org._id, employees, hr)],
        ['Statutory challans', () => seedChallans(org._id)],
        ['Live-tracking breadcrumbs', () => seedTracking(org._id, emps)],
        ['Transfer history', () => seedTransfer(org._id, emps, hr)],
        ['Notice & policy acknowledgments', () => seedAcks(org._id, employees)],
        ['Payroll history (previous 3 months)', () => seedPayrollHistory(org._id, employees)],
        ['Attendance history (~60 days)', () => seedAttendanceHistory(org._id, employees)],
        ['Device change requests', () => seedDeviceRequests(org._id, emps)],
        ['Attendance awaiting approval', () => seedPendingAttendance(org._id, employees)],
        ['Daily incentive log', () => seedDailyIncentives(org._id, emps, hr)],
        ['Referrals', () => seedReferrals(org._id, emps)],
    ]
    let failed = 0
    for (const [label, fn] of steps) {
        try { await fn(); log(`${label} ready.`) } catch (err) { failed++; log(`FAILED — ${label}: ${err.message}`) }
    }
    log(failed ? `Gaps seed finished with ${failed} failed step(s).` : 'Gaps seed (6 of 6) complete.')
    await mongoose.connection.close()
    process.exit(failed ? 1 : 0)
}

run().catch(async (err) => {
    log('FATAL:', err?.message || err)
    try { await mongoose.connection.close() } catch { /* ignore */ }
    process.exit(1)
})
