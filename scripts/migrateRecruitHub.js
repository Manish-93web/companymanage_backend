// ─────────────────────────────────────────────────────────────────────────────
//  One-time migration: standalone RecruitHub  →  DigitalBrandAI recruitment module.
//
//  RecruitHub is a separate app/DB. This pulls its Jobs / JobSeekers / JobApplications
//  into a DigitalBrandAI TENANT database under the new models, scoped to ONE target org.
//  RecruitHub Users/Organizations are NOT migrated — DigitalBrandAI already owns identity,
//  org tree, auth and permissions (the whole reason we consolidated).
//
//  REVIEW BEFORE RUNNING AGAINST REAL DATA. Dry-run is the default.
//
//  USAGE (target = the DigitalBrandAI tenant DB; source = the old RecruitHub DB):
//    MONGODB_URI="mongodb://.../ems_tenant_acme" \
//    RECRUITHUB_MONGO_URI="mongodb://.../recruithub" \
//    TARGET_ORG_ID="665f...e1" \
//    DRY_RUN=true \
//    node scripts/migrateRecruitHub.js
//
//  Set DRY_RUN=false to actually write. Idempotent: skips jobs/candidates/applications
//  that already exist (by title+org / email+org / job+email).
// ─────────────────────────────────────────────────────────────────────────────
import mongoose from 'mongoose';
import { Job } from '../models/Job.model.js';
import { Candidate } from '../models/Candidate.model.js';
import { JobApplication } from '../models/JobApplication.model.js';

const log = (...a) => console.log('[migrate-recruithub]', ...a);
const DRY_RUN = process.env.DRY_RUN !== 'false'; // default true

// ── Minimal read-only schemas for the SOURCE RecruitHub DB ────────────────────
const rhJobSchema = new mongoose.Schema({}, { strict: false, collection: 'jobs' });
const rhSeekerSchema = new mongoose.Schema({}, { strict: false, collection: 'jobseekers' });
const rhAppSchema = new mongoose.Schema({}, { strict: false, collection: 'jobapplications' });

const mapStatus = (s) => (['draft', 'published', 'closed', 'archived'].includes(s) ? s : 'draft');
const mapAppStatus = (s) => (['applied', 'shortlisted', 'interview', 'offer', 'hired', 'rejected'].includes(s) ? s : 'applied');

async function run() {
    if (!process.env.MONGODB_URI) { log('ERROR: MONGODB_URI (target DigitalBrandAI tenant DB) is required.'); process.exit(1); }
    if (!process.env.RECRUITHUB_MONGO_URI) { log('ERROR: RECRUITHUB_MONGO_URI (source) is required.'); process.exit(1); }
    if (!process.env.TARGET_ORG_ID) { log('ERROR: TARGET_ORG_ID (DigitalBrandAI organization to attach jobs to) is required.'); process.exit(1); }

    const orgId = new mongoose.Types.ObjectId(process.env.TARGET_ORG_ID);

    // Target = default connection (DigitalBrandAI tenantModel proxies resolve here in a standalone script)
    await mongoose.connect(process.env.MONGODB_URI);
    log(`Target DigitalBrandAI DB: ${mongoose.connection.name}  (DRY_RUN=${DRY_RUN})`);

    // Source = a separate RecruitHub connection
    const src = await mongoose.createConnection(process.env.RECRUITHUB_MONGO_URI).asPromise();
    const RHJob = src.model('RHJob', rhJobSchema);
    const RHSeeker = src.model('RHSeeker', rhSeekerSchema);
    const RHApp = src.model('RHApp', rhAppSchema);
    log(`Source RecruitHub DB: ${src.name}`);

    const stats = { jobs: 0, candidates: 0, applications: 0, skipped: 0 };
    const jobIdMap = new Map();      // RH job _id → DigitalBrandAI job _id
    const candidateIdMap = new Map(); // RH seeker email → DigitalBrandAI candidate _id

    // ── Jobs ──────────────────────────────────────────────────────────────────
    for (const j of await RHJob.find({}).lean()) {
        const existing = await Job.findOne({ organizationID: orgId, title: j.title });
        if (existing) { jobIdMap.set(String(j._id), existing._id); stats.skipped++; continue; }
        const doc = {
            organizationID: orgId,
            title: j.title, companyName: j.companyName, companyWebsite: j.companyWebsite,
            location: j.location || 'NA', employmentType: j.employmentType, workMode: j.workMode,
            experienceMin: j.experienceMin, experienceMax: j.experienceMax,
            salaryCurrency: j.salaryCurrency, salaryMin: j.salaryMin, salaryMax: j.salaryMax,
            skills: j.skills || [], description: j.description || '', responsibilities: j.responsibilities || [],
            requirements: j.requirements || [], benefits: j.benefits || [],
            status: mapStatus(j.status), visibility: j.visibility || 'public',
            applicationDeadline: j.applicationDeadline || null, publishedAt: j.publishedAt || null,
        };
        if (DRY_RUN) { jobIdMap.set(String(j._id), new mongoose.Types.ObjectId()); stats.jobs++; continue; }
        const created = await Job.create(doc);
        jobIdMap.set(String(j._id), created._id);
        stats.jobs++;
    }
    log(`Jobs: ${stats.jobs} to migrate, ${stats.skipped} already present.`);

    // ── Candidates (JobSeekers) ─────────────────────────────────────────────────
    for (const s of await RHSeeker.find({}).lean()) {
        const email = (s.email || '').toLowerCase().trim();
        if (!email) continue;
        const existing = await Candidate.findOne({ organizationID: orgId, email });
        if (existing) { candidateIdMap.set(email, existing._id); continue; }
        const doc = {
            organizationID: orgId, fullName: s.fullName || email, email, mobile: s.mobile || '',
            preferredLocation: s.preferredLocation, qualification: s.qualification, currentDesignation: s.currentDesignation,
            experience: s.experience, currentSalary: s.currentSalary, expectedSalary: s.expectedSalary,
            currentCtc: s.currentCtc, expectedCtc: s.expectedCtc, resumeUrl: s.resumeUrl, resumeFilename: s.resumeFilename,
            rating: s.rating || 0, tags: s.tags || [], skills: s.skills || [], parsedData: s.parsedData,
            emailVerified: !!s.emailVerified,
        };
        if (DRY_RUN) { candidateIdMap.set(email, new mongoose.Types.ObjectId()); stats.candidates++; continue; }
        const created = await Candidate.create(doc);
        candidateIdMap.set(email, created._id);
        stats.candidates++;
    }
    log(`Candidates: ${stats.candidates} to migrate.`);

    // ── Applications ─────────────────────────────────────────────────────────────
    for (const a of await RHApp.find({}).lean()) {
        const digitalBrandAIJobId = jobIdMap.get(String(a.job));
        if (!digitalBrandAIJobId) { stats.skipped++; continue; }
        const email = (a.candidateEmail || '').toLowerCase().trim();
        if (!DRY_RUN) {
            const dup = await JobApplication.findOne({ job: digitalBrandAIJobId, candidateEmail: email });
            if (dup) { stats.skipped++; continue; }
        }
        const doc = {
            job: digitalBrandAIJobId, organizationID: orgId, candidate: candidateIdMap.get(email) || null,
            candidateName: a.candidateName || email, candidateEmail: email, candidatePhone: a.candidatePhone || 'NA',
            resumeUrl: a.resumeUrl, resumeFilename: a.resumeFilename, coverLetter: a.coverLetter,
            expectedCtc: a.expectedCtc, currentCtc: a.currentCtc, experience: a.experience,
            status: mapAppStatus(a.status), timeline: a.timeline || undefined, source: a.source || 'recruithub_migration',
        };
        if (!DRY_RUN) await JobApplication.create(doc);
        stats.applications++;
    }
    log(`Applications: ${stats.applications} to migrate.`);

    log(`DONE. ${DRY_RUN ? '(DRY RUN — nothing written. Set DRY_RUN=false to apply.)' : '(written)'}`, stats);
    await src.close();
    await mongoose.connection.close();
}

run().catch(async (e) => { log('FATAL', e.message); try { await mongoose.connection.close(); } catch { /* */ } process.exit(1); });
