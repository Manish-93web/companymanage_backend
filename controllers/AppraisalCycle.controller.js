import { AppraisalCycle } from '../models/AppraisalCycle.model.js'
import { AppraisalTemplate } from '../models/AppraisalTemplate.model.js'
import { Appraisal } from '../models/Appraisal.model.js'
import { Employee } from '../models/Employee.model.js'
import { Salary } from '../models/Salary.model.js'
import { logAction } from '../utils/logger.js'
import { fetchAncestorOrganizationIds } from '../utils/hierarchy.js'
import { resolveScopedOrgIds, resolveListOrgIds } from '../utils/orgScopeGuard.js'
import { buildDepartmentPath, buildDesignationPath } from '../utils/hierarchyHelpers.js'
import { JobGrade } from '../models/JobGrade.model.js'
import mongoose from 'mongoose'

// Case-insensitive substring search — same escaping convention as SalarySet.controller.js.
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// ─── Save Cycle (Create or Update) ─────────────────────────────────────────────
// Single upsert endpoint: body.id present → update that cycle, absent → create a new one.
// Replaces the old separate POST /create + PATCH /update/:id pair.
//
// Update rules (unchanged from the old handler):
//   Draft      → all fields editable
//   Active     → only safe fields: name, deadlines, effectiveFrom, notes, bellCurve
//                (template/period/org/inclusions are frozen — employees already enrolled)
//   Closed / Completed → same safe fields as Active
export const HandleSaveAppraisalCycle = async (req, res) => {
    try {
        const { id } = req.body

        if (id) {
            // ─── Update ───
            const query = { _id: id }
            if (req.Role !== "Admin") query.organizationID = { $in: [...(await resolveScopedOrgIds(req))] }   // own tree ∪ grant — docs/ORG_SCOPE.md

            const cycle = await AppraisalCycle.findOne(query)
            if (!cycle) return res.status(404).json({ success: false, message: "Cycle not found" })

            // Fields that are always safe to change regardless of status
            const safeFields = [
                'name', 'selfAssessmentDeadline', 'managerReviewDeadline',
                'hrApprovalDeadline', 'effectiveFrom', 'notes', 'bellCurve'
            ]

            // Fields only allowed while still in Draft (no employee records created yet)
            const draftOnlyFields = [
                'templateID', 'periodType', 'periodStart', 'periodEnd',
                'includedDepartments', 'includedDesignations'
            ]

            const allowed = cycle.status === "Draft"
                ? [...safeFields, ...draftOnlyFields]
                : safeFields

            const updateData = {}
            const blockedFields = []
            for (const key of Object.keys(req.body)) {
                if (key === 'id') continue
                if (allowed.includes(key)) {
                    updateData[key] = req.body[key]
                } else if (draftOnlyFields.includes(key) && cycle.status !== "Draft") {
                    blockedFields.push(key)
                }
            }

            if (blockedFields.length > 0) {
                return res.status(400).json({
                    success: false,
                    message: `Cannot change ${blockedFields.join(', ')} on an ${cycle.status} cycle — employees are already enrolled. You can still update the cycle name, deadlines, effective date, notes, and bell curve settings.`
                })
            }

            if (Object.keys(updateData).length === 0)
                return res.status(400).json({ success: false, message: "No valid fields to update." })

            const oldData = cycle.toObject()
            const updated = await AppraisalCycle.findByIdAndUpdate(id, updateData, { new: true })
            logAction(req, "UPDATE", "Appraisal", id, "AppraisalCycle", oldData, updateData, `Appraisal cycle updated`)
            return res.status(200).json({ success: true, message: "Cycle updated", data: updated })
        }

        // ─── Create ───
        const {
            name, templateID, periodType, periodStart, periodEnd,
            selfAssessmentDeadline, managerReviewDeadline, hrApprovalDeadline,
            effectiveFrom, includedDepartments, includedDesignations, notes,
            organizationID: bodyOrgID
        } = req.body
        // Admin token has no ORGID — they must pass organizationID in the body
        const orgID = req.ORGID || bodyOrgID
        if (!orgID) return res.status(400).json({ success: false, message: "organizationID is required" })

        if (!name?.trim()) return res.status(400).json({ success: false, message: "Cycle name is required" })
        if (!templateID) return res.status(400).json({ success: false, message: "Template is required" })
        if (!periodStart || !periodEnd) return res.status(400).json({ success: false, message: "Period start and end are required" })
        if (!selfAssessmentDeadline) return res.status(400).json({ success: false, message: "Self-assessment deadline is required" })
        if (!managerReviewDeadline) return res.status(400).json({ success: false, message: "Manager review deadline is required" })
        if (!effectiveFrom) return res.status(400).json({ success: false, message: "Effective from date is required" })

        // Validate dates are in order
        const pStart = new Date(periodStart), pEnd = new Date(periodEnd)
        const saDeadline = new Date(selfAssessmentDeadline)
        const mrDeadline = new Date(managerReviewDeadline)
        if (pEnd <= pStart) return res.status(400).json({ success: false, message: "Period end must be after period start" })
        if (mrDeadline <= saDeadline) return res.status(400).json({ success: false, message: "Manager review deadline must be after self-assessment deadline" })

        // Validate template: belongs to own org OR any ancestor org (inherited templates)
        const ancestorIds = await fetchAncestorOrganizationIds(orgID)
        const visibleOrgIds = [orgID, ...ancestorIds].map(id => new mongoose.Types.ObjectId(id))
        const template = await AppraisalTemplate.findOne({ _id: templateID, organizationID: { $in: visibleOrgIds }, isActive: true })
        if (!template) return res.status(404).json({ success: false, message: "Active template not found for this organization or its parent organizations" })

        const performedBy = req.HRid || req.EMid || null
        const { bellCurve } = req.body
        const cycle = await AppraisalCycle.create({
            name: name.trim(),
            organizationID: orgID,
            templateID,
            periodType: periodType || "Annual",
            periodStart: pStart,
            periodEnd: pEnd,
            selfAssessmentDeadline: saDeadline,
            managerReviewDeadline: mrDeadline,
            hrApprovalDeadline: hrApprovalDeadline ? new Date(hrApprovalDeadline) : null,
            effectiveFrom: new Date(effectiveFrom),
            includedDepartments: includedDepartments || [],
            includedDesignations: includedDesignations || [],
            notes: notes || "",
            bellCurve: bellCurve || { enabled: false, bands: [] },
            status: "Draft",
            createdBy: performedBy,
            createdByModel: req.HRid ? 'HumanResources' : 'Employee',
            createdByRole: req.Role || ""
        })

        logAction(req, "CREATE", "Appraisal", cycle._id, "AppraisalCycle", {}, cycle.toObject(), `Appraisal cycle "${name}" created`)
        return res.status(200).json({ success: true, message: "Appraisal cycle created", data: cycle })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── Get Active Cycles for Employee / Manager ────────────────────────────────
/**
 * GET /active  (uses VerifyAnyAuthenticatedUser)
 * Returns Active cycles for the employee's own org — used by Employee/Manager
 * to populate cycle picker dropdowns.
 */
export const HandleGetActiveCyclesForEmployee = async (req, res) => {
    try {
        const orgID = req.ORGID
        if (!orgID) return res.status(400).json({ success: false, message: "Organization not found in token" })
        const cycles = await AppraisalCycle.find({ organizationID: orgID, status: "Active" })
            .select('name status periodType periodStart periodEnd')
            .sort({ createdAt: -1 })
        return res.status(200).json({ success: true, data: cycles })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── Get All Cycles ───────────────────────────────────────────────────────────
export const HandleGetAllAppraisalCycles = async (req, res) => {
    try {
        const { search, page = 1, limit = 20 } = req.query
        const query = {}
        if (req.query.status) query.status = req.query.status
        if (search && search.trim()) query.name = new RegExp(escapeRegex(search.trim()), 'i')

        // Own tree ∪ explicit multi-org grant, narrowed to a picked org if one was requested —
        // null (Admin, nothing picked) means no org filter at all. docs/ORG_SCOPE.md.
        const orgIds = await resolveListOrgIds(req, req.query.organizationID)
        if (orgIds) query.organizationID = { $in: orgIds.map(id => new mongoose.Types.ObjectId(id)) }

        const skip = (parseInt(page) - 1) * parseInt(limit)
        const [cycles, total] = await Promise.all([
            AppraisalCycle.find(query)
                .populate('templateID', 'name ratingScale')
                .populate('organizationID', 'name')
                .sort({ createdAt: -1 })
                .skip(skip).limit(parseInt(limit)),
            AppraisalCycle.countDocuments(query),
        ])
        return res.status(200).json({
            success: true,
            data: cycles,
            pagination: { total, page: parseInt(page), limit: parseInt(limit), pages: Math.ceil(total / limit) },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── Get One Cycle ────────────────────────────────────────────────────────────
export const HandleGetAppraisalCycleById = async (req, res) => {
    try {
        const { id } = req.params
        const query = { _id: id }
        if (req.Role !== "Admin") {
            // Allow own org + descendants
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const visibleOrgIds = [...(await resolveScopedOrgIds(req))].map(i => new mongoose.Types.ObjectId(i))
            query.organizationID = { $in: visibleOrgIds }
        }

        const cycle = await AppraisalCycle.findOne(query)
            .populate('templateID')
            .populate('includedDepartments', 'name')
            .populate('includedDesignations', 'title')
        if (!cycle) return res.status(404).json({ success: false, message: "Cycle not found" })
        return res.status(200).json({ success: true, data: cycle })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── Activate Cycle ───────────────────────────────────────────────────────────
/**
 * Activating a cycle bulk-creates Appraisal records for all eligible active employees.
 * KPI criteria and salary snapshots are captured at this moment.
 */
export const HandleActivateAppraisalCycle = async (req, res) => {
    try {
        const { id } = req.params
        const query = { _id: id }
        if (req.Role !== "Admin") query.organizationID = { $in: [...(await resolveScopedOrgIds(req))] }   // own tree ∪ grant — docs/ORG_SCOPE.md

        const cycle = await AppraisalCycle.findOne(query).populate('templateID')
        if (!cycle) return res.status(404).json({ success: false, message: "Cycle not found" })
        if (cycle.status !== "Draft")
            return res.status(400).json({ success: false, message: "Only Draft cycles can be activated" })

        const template = cycle.templateID
        if (!template) return res.status(400).json({ success: false, message: "Template not found for this cycle" })

        // Build employee filter
        const empFilter = {
            organizationID: cycle.organizationID,
            status: "Active"
        }
        if (cycle.includedDepartments?.length > 0) empFilter.department = { $in: cycle.includedDepartments }
        if (cycle.includedDesignations?.length > 0) empFilter.designation = { $in: cycle.includedDesignations }

        const employees = await Employee.find(empFilter)
            .populate('department', 'name parentDepartment')
            .populate('designation', 'name parentDesignation')
            .populate('jobGrade', 'name level')
            .lean()

        if (employees.length === 0)
            return res.status(400).json({ success: false, message: "No active employees found for this cycle's scope" })

        // Build KPI snapshot from template criteria
        const kpiSnapshot = template.criteria.map(c => ({
            criteriaName: c.name,
            description: c.description || "",
            weightage: c.weightage,
            maxScore: c.maxScore,
            selfScore: null,
            selfRemark: "",
            managerScore: null,
            managerRemark: "",
            hrAdjustedScore: null
        }))

        // Bulk-create appraisals
        const appraisalDocs = []
        for (const emp of employees) {
            // Skip if appraisal already exists (idempotent)
            const exists = await Appraisal.findOne({ employeeID: emp._id, appraisalCycleID: cycle._id })
            if (exists) continue

            // Get latest salary for snapshot
            const latestSalary = await Salary.findOne({ employee: emp._id, organizationID: cycle.organizationID }).sort({ createdAt: -1 }).lean()

            // Get reporting manager name. Primary preferred; fall back to matrix so the
            // appraisal still has a designated reviewer if no primary manager is set.
            let reportingManagerName = ""
            let reportingManagerID = null
            const preferredMgrId = emp.reportingManagerIDs?.[0] || emp.matrixManagerIDs?.[0] || null
            if (preferredMgrId) {
                reportingManagerID = preferredMgrId
                const mgr = await Employee.findById(reportingManagerID).select('firstname lastname').lean()
                if (mgr) reportingManagerName = `${mgr.firstname} ${mgr.lastname || ""}`.trim()
            }

            appraisalDocs.push({
                employeeID: emp._id,
                organizationID: cycle.organizationID,
                appraisalCycleID: cycle._id,
                templateID: template._id,
                employeeSnapshot: {
                    empCode: emp.empCode || "",
                    firstname: emp.firstname || "",
                    lastname: emp.lastname || "",
                    departmentID: emp.department?._id || null,
                    departmentName: emp.department?.name || "",
                    departmentPath: await buildDepartmentPath(emp.department?._id || emp.department),
                    designationID: emp.designation?._id || null,
                    designationName: emp.designation?.title || emp.designation?.name || "",
                    designationPath: await buildDesignationPath(emp.designation?._id || emp.designation),
                    jobGradeID: emp.jobGrade?._id || emp.jobGrade || null,
                    jobGradeName: emp.jobGrade?.name || (emp.jobGrade ? (await JobGrade.findById(emp.jobGrade).select('name').lean())?.name || "" : ""),
                    joiningDate: emp.joiningDate || null,
                    reportingManagerID,
                    reportingManagerName,
                    gender: emp.gender || ""
                },
                salarySnapshot: {
                    basicpay: latestSalary?.basicpay || 0,
                    netpay: latestSalary?.netpay || 0,
                    grossSalary: latestSalary?.totalSalary || latestSalary?.netpay || 0
                },
                kpiScores: kpiSnapshot,
                // Frozen here so a template edited mid-cycle can't retroactively change how
                // an in-flight appraisal scores. goalScores themselves are snapshotted later,
                // at self-assessment time — goals are usually written after the cycle opens.
                goalWeightage: template.goalWeightage || 0,
                // Frozen for the same reason: mid-cycle template edits must not change how
                // an in-flight appraisal scores, nor who can see reviewer names on it.
                // `anonymous` defaults TRUE, so an undefined must read as true, not false.
                peerReviewConfig: {
                    enabled:   !!template.peerReview?.enabled,
                    anonymous: template.peerReview?.anonymous !== false,
                    weightage: template.peerReview?.weightage || 0
                },
                potentialRatingEnabled: !!template.potentialRatingEnabled,
                status: "Self-Pending",
                effectiveFrom: cycle.effectiveFrom
            })
        }

        if (appraisalDocs.length > 0) {
            await Appraisal.insertMany(appraisalDocs)
        }

        // Update cycle status and counts
        const totalCreated = await Appraisal.countDocuments({ appraisalCycleID: cycle._id })
        await AppraisalCycle.findByIdAndUpdate(cycle._id, {
            status: "Active",
            activatedAt: new Date(),
            totalEmployees: totalCreated,
            selfPendingCount: totalCreated,
            managerPendingCount: 0,
            hrPendingCount: 0,
            approvedCount: 0,
            rejectedCount: 0
        })

        logAction(req, "UPDATE", "Appraisal", cycle._id, "AppraisalCycle", { status: "Draft" }, { status: "Active" }, `Appraisal cycle "${cycle.name}" activated with ${totalCreated} employees`)
        return res.status(200).json({ success: true, message: `Cycle activated. ${totalCreated} appraisals created.`, totalEmployees: totalCreated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── Close Cycle ──────────────────────────────────────────────────────────────
export const HandleCloseAppraisalCycle = async (req, res) => {
    try {
        const { id } = req.params
        const query = { _id: id }
        if (req.Role !== "Admin") query.organizationID = { $in: [...(await resolveScopedOrgIds(req))] }   // own tree ∪ grant — docs/ORG_SCOPE.md

        const cycle = await AppraisalCycle.findOne(query)
        if (!cycle) return res.status(404).json({ success: false, message: "Cycle not found" })
        if (!["Active"].includes(cycle.status))
            return res.status(400).json({ success: false, message: "Only Active cycles can be closed" })

        const pendingCount = await Appraisal.countDocuments({
            appraisalCycleID: id,
            status: { $in: ["Self-Pending", "Manager-Pending", "HR-Pending"] }
        })

        if (pendingCount > 0 && !req.body.force)
            return res.status(400).json({
                success: false,
                message: `${pendingCount} appraisals are still pending. Pass { force: true } to close anyway.`,
                pendingCount
            })

        await AppraisalCycle.findByIdAndUpdate(id, { status: "Closed", closedAt: new Date() })
        logAction(req, "UPDATE", "Appraisal", id, "AppraisalCycle", { status: "Active" }, { status: "Closed" }, `Appraisal cycle "${cycle.name}" closed`)
        return res.status(200).json({ success: true, message: "Cycle closed" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── Delete Cycle ─────────────────────────────────────────────────────────────
// Draft                   → always deletable (no employee records)
// Active (no submissions) → deletable (employees haven't filled anything yet)
// Active/Closed with any submitted assessment → BLOCKED
// Rule: blocked if ANY appraisal in the cycle has moved past Self-Pending
//       OR if any employee has actually filled their self-assessment
export const HandleDeleteAppraisalCycle = async (req, res) => {
    try {
        const { id } = req.params
        const query = { _id: id }
        if (req.Role !== "Admin") query.organizationID = { $in: [...(await resolveScopedOrgIds(req))] }   // own tree ∪ grant — docs/ORG_SCOPE.md

        const cycle = await AppraisalCycle.findOne(query)
        if (!cycle) return res.status(404).json({ success: false, message: "Cycle not found" })

        if (cycle.status !== "Draft") {
            // Check if any employee has submitted anything
            const submittedCount = await Appraisal.countDocuments({
                appraisalCycleID: id,
                $or: [
                    { status: { $in: ["Manager-Pending", "HR-Pending", "Approved", "Rejected"] } },
                    { "selfAssessment.submittedAt": { $ne: null } }
                ]
            })

            if (submittedCount > 0) {
                return res.status(400).json({
                    success: false,
                    message: `Cannot delete this cycle — ${submittedCount} employee(s) have already submitted their appraisal. Deleting now would erase their work. You can close the cycle instead.`,
                    submittedCount
                })
            }

            // Active cycle but nobody filled anything — safe to delete along with empty appraisal records
            await Appraisal.deleteMany({ appraisalCycleID: id })
        }

        await AppraisalCycle.findByIdAndDelete(id)
        logAction(req, "DELETE", "Appraisal", id, "AppraisalCycle", cycle.toObject(), {}, `Appraisal cycle "${cycle.name}" deleted`)
        return res.status(200).json({ success: true, message: "Cycle deleted successfully" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── Run Bell Curve Normalization ─────────────────────────────────────────────
/**
 * POST /normalize/:id
 * Auto-distributes grades across configured bell curve bands.
 * Algorithm:
 *   1. Fetch all Approved appraisals for the cycle, sorted by finalRatingScore DESC.
 *   2. For each band (sorted by grade order from template), allocate
 *      Math.round(totalApproved * targetPercentage / 100) employees.
 *   3. Assign the grade, save originalGrade if not already set.
 *   4. Recalculate incrementAmount based on new grade's rule from template.
 *   5. Mark normalizationStatus = "Completed" on cycle.
 */
export const HandleRunNormalization = async (req, res) => {
    try {
        const { id } = req.params
        const query = { _id: id }
        if (req.Role !== "Admin") {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const visibleOrgIds = [...(await resolveScopedOrgIds(req))].map(i => new mongoose.Types.ObjectId(i))
            query.organizationID = { $in: visibleOrgIds }
        }

        const cycle = await AppraisalCycle.findOne(query).populate('templateID')
        if (!cycle) return res.status(404).json({ success: false, message: "Cycle not found" })
        if (!cycle.bellCurve?.enabled) return res.status(400).json({ success: false, message: "Bell curve is not enabled for this cycle" })
        if (!cycle.bellCurve.bands?.length) return res.status(400).json({ success: false, message: "No bell curve bands configured" })

        const bands = cycle.bellCurve.bands
        const totalBandPct = bands.reduce((s, b) => s + b.targetPercentage, 0)
        if (Math.abs(totalBandPct - 100) > 0.5)
            return res.status(400).json({ success: false, message: `Band percentages must sum to 100 (currently ${totalBandPct})` })

        // Fetch all approved appraisals sorted by score DESC
        const appraisals = await Appraisal.find({ appraisalCycleID: id, status: "Approved" })
            .sort({ finalRatingScore: -1 })
            .lean()

        if (appraisals.length === 0)
            return res.status(400).json({ success: false, message: "No approved appraisals found to normalize" })

        const template = cycle.templateID
        const incrementRules = template?.incrementRules || []
        const total = appraisals.length
        const performedBy = req.HRid || req.EMid || null
        const performedByName = req.Name || ""
        const now = new Date()

        // Build allocation: for each band, compute how many employees it gets
        // Use floor first, then give remainder to the band with highest remainder
        const rawAllocations = bands.map(b => ({
            grade: b.grade,
            targetPercentage: b.targetPercentage,
            exact: total * b.targetPercentage / 100,
            count: Math.floor(total * b.targetPercentage / 100),
        }))
        let allocated = rawAllocations.reduce((s, b) => s + b.count, 0)
        const remainder = total - allocated
        // Give remainder slots to bands with largest fractional parts
        rawAllocations
            .map((b, i) => ({ i, frac: b.exact - b.count }))
            .sort((a, b) => b.frac - a.frac)
            .slice(0, remainder)
            .forEach(({ i }) => rawAllocations[i].count++)

        // Assign grades by slice
        const bulkOps = []
        let cursor = 0
        for (const band of rawAllocations) {
            const slice = appraisals.slice(cursor, cursor + band.count)
            cursor += band.count

            // Find matching increment rule for this grade
            const rule = incrementRules.find(r => r.grade === band.grade)

            for (const appraisal of slice) {
                const updateFields = {
                    finalGrade: band.grade,
                    bellCurveNormalized: true,
                    normalizedAt: now,
                    normalizedBy: performedBy,
                    normalizedByName: performedByName,
                }
                // Preserve original grade on first normalization
                if (!appraisal.originalGrade) {
                    updateFields.originalGrade = appraisal.finalGrade || ""
                }
                // Recalculate increment if rule found
                if (rule) {
                    const basicPay = appraisal.salarySnapshot?.basicpay || 0
                    let incrementAmount = 0
                    if (rule.incrementType === "Percentage") {
                        incrementAmount = parseFloat(((basicPay * rule.incrementValue) / 100).toFixed(2))
                    } else if (rule.incrementType === "Flat") {
                        incrementAmount = rule.incrementValue
                    }
                    updateFields.incrementType = rule.incrementType
                    updateFields.incrementValue = rule.incrementValue
                    updateFields.incrementAmount = incrementAmount
                    updateFields.newBasicPay = parseFloat((basicPay + incrementAmount).toFixed(2))
                }
                bulkOps.push({
                    updateOne: {
                        filter: { _id: appraisal._id },
                        update: { $set: updateFields }
                    }
                })
            }
        }

        if (bulkOps.length > 0) await Appraisal.bulkWrite(bulkOps)

        await AppraisalCycle.findByIdAndUpdate(id, {
            'bellCurve.normalizationStatus': "Completed",
            'bellCurve.normalizedAt': now,
            'bellCurve.normalizedBy': performedBy,
            'bellCurve.normalizedByName': performedByName,
        })

        // Return updated calibration data
        const updatedAppraisals = await Appraisal.find({ appraisalCycleID: id, status: "Approved" })
            .select('employeeSnapshot finalRatingScore finalGrade originalGrade bellCurveNormalized incrementType incrementValue incrementAmount')
            .sort({ finalRatingScore: -1 })

        logAction(req, "UPDATE", "Appraisal", id, "AppraisalCycle", {}, { normalizationStatus: "Completed" }, `Bell curve normalization run for cycle`)
        return res.status(200).json({
            success: true,
            message: `Normalization complete. ${bulkOps.length} appraisals updated.`,
            data: updatedAppraisals
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── Get Calibration Data ─────────────────────────────────────────────────────
/**
 * GET /calibration/:id
 * Returns all Approved appraisals for a cycle sorted by score DESC,
 * for use in the HR calibration screen.
 */
export const HandleGetCalibrationData = async (req, res) => {
    try {
        const { id } = req.params
        const query = { _id: id }
        if (req.Role !== "Admin") {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const visibleOrgIds = [...(await resolveScopedOrgIds(req))].map(i => new mongoose.Types.ObjectId(i))
            query.organizationID = { $in: visibleOrgIds }
        }

        const cycle = await AppraisalCycle.findOne(query)
        if (!cycle) return res.status(404).json({ success: false, message: "Cycle not found" })

        const appraisals = await Appraisal.find({ appraisalCycleID: id, status: "Approved" })
            .select('employeeSnapshot finalRatingScore finalGrade originalGrade bellCurveNormalized incrementType incrementValue incrementAmount salarySnapshot potentialRating hrPotentialRating potentialRemark potentialRatingEnabled peerRatingScore')
            .sort({ finalRatingScore: -1 })

        return res.status(200).json({ success: true, data: appraisals })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── Save Manual Calibration Overrides ────────────────────────────────────────
/**
 * POST /calibration/:id
 * Body: { adjustments: [{ appraisalId, newGrade?, newPotentialRating? }] }
 * HR manually overrides individual employee grades after auto-normalization.
 * Recalculates incrementAmount based on new grade from template.
 *
 * `newPotentialRating` is the 9-box potential override (§5d) — the same calibration
 * conversation that moves someone's grade is where their potential band gets challenged
 * too, so both axes are adjusted in one pass rather than on two separate screens. It never
 * touches finalGrade or the increment: potential carries no money.
 */
export const HandleSaveCalibration = async (req, res) => {
    try {
        const { id } = req.params
        const { adjustments } = req.body

        if (!adjustments || !Array.isArray(adjustments) || adjustments.length === 0)
            return res.status(400).json({ success: false, message: "adjustments array is required" })

        const query = { _id: id }
        if (req.Role !== "Admin") {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const visibleOrgIds = [...(await resolveScopedOrgIds(req))].map(i => new mongoose.Types.ObjectId(i))
            query.organizationID = { $in: visibleOrgIds }
        }

        const cycle = await AppraisalCycle.findOne(query).populate('templateID')
        if (!cycle) return res.status(404).json({ success: false, message: "Cycle not found" })

        const incrementRules = cycle.templateID?.incrementRules || []
        const performedBy = req.HRid || req.EMid || null
        const performedByName = req.Name || ""
        const now = new Date()

        const bulkOps = []
        for (const adj of adjustments) {
            // A row may carry a grade override, a potential override, or both — HR
            // challenging only someone's potential band must not be silently dropped.
            const hasGrade = !!adj.newGrade
            const hasPotential = adj.newPotentialRating !== undefined
            if (!adj.appraisalId || (!hasGrade && !hasPotential)) continue

            const appraisal = await Appraisal.findOne({ _id: adj.appraisalId, appraisalCycleID: id }).lean()
            if (!appraisal) continue

            const updateFields = {
                normalizedAt: now,
                normalizedBy: performedBy,
                normalizedByName: performedByName,
            }

            if (hasPotential) {
                if (adj.newPotentialRating === null || adj.newPotentialRating === "") {
                    updateFields.hrPotentialRating = null
                } else {
                    const pr = Number(adj.newPotentialRating)
                    if (isNaN(pr) || pr < 1 || pr > 5)
                        return res.status(400).json({ success: false, message: "Potential rating must be between 1 and 5" })
                    updateFields.hrPotentialRating = pr
                }
            }

            // Everything below is the grade axis only. `bellCurveNormalized` and
            // `originalGrade` describe a GRADE change, so a potential-only edit must not
            // set them — that would flag the row as rating-normalized in every report.
            const rule = hasGrade ? incrementRules.find(r => r.grade === adj.newGrade) : null
            if (hasGrade) {
                updateFields.finalGrade = adj.newGrade
                updateFields.bellCurveNormalized = true
                if (!appraisal.originalGrade) {
                    updateFields.originalGrade = appraisal.finalGrade || ""
                }
            }

            if (rule) {
                const basicPay = appraisal.salarySnapshot?.basicpay || 0
                let incrementAmount = 0
                if (rule.incrementType === "Percentage") {
                    incrementAmount = parseFloat(((basicPay * rule.incrementValue) / 100).toFixed(2))
                } else if (rule.incrementType === "Flat") {
                    incrementAmount = rule.incrementValue
                }
                updateFields.incrementType = rule.incrementType
                updateFields.incrementValue = rule.incrementValue
                updateFields.incrementAmount = incrementAmount
                updateFields.newBasicPay = parseFloat((appraisal.salarySnapshot?.basicpay + incrementAmount).toFixed(2))
            }

            bulkOps.push({
                updateOne: {
                    filter: { _id: adj.appraisalId },
                    update: { $set: updateFields }
                }
            })
        }

        if (bulkOps.length > 0) await Appraisal.bulkWrite(bulkOps)

        await AppraisalCycle.findByIdAndUpdate(id, {
            'bellCurve.normalizationStatus': "Completed",
            'bellCurve.normalizedAt': now,
            'bellCurve.normalizedBy': performedBy,
            'bellCurve.normalizedByName': performedByName,
        })

        logAction(req, "UPDATE", "Appraisal", id, "AppraisalCycle", {}, { calibrationSaved: bulkOps.length }, `Manual calibration saved: ${bulkOps.length} overrides`)
        return res.status(200).json({ success: true, message: `${bulkOps.length} calibration override(s) saved` })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── Get Cycle Stats (quick dashboard card) ───────────────────────────────────
export const HandleGetAppraisalCycleStats = async (req, res) => {
    try {
        const { id } = req.params
        const query = { _id: id }
        if (req.Role !== "Admin") {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const visibleOrgIds = [...(await resolveScopedOrgIds(req))].map(i => new mongoose.Types.ObjectId(i))
            query.organizationID = { $in: visibleOrgIds }
        }

        const cycle = await AppraisalCycle.findOne(query)
        if (!cycle) return res.status(404).json({ success: false, message: "Cycle not found" })

        const [selfPending, managerPending, hrPending, approved, rejected, total] = await Promise.all([
            Appraisal.countDocuments({ appraisalCycleID: id, status: "Self-Pending" }),
            Appraisal.countDocuments({ appraisalCycleID: id, status: "Manager-Pending" }),
            Appraisal.countDocuments({ appraisalCycleID: id, status: "HR-Pending" }),
            Appraisal.countDocuments({ appraisalCycleID: id, status: "Approved" }),
            Appraisal.countDocuments({ appraisalCycleID: id, status: "Rejected" }),
            Appraisal.countDocuments({ appraisalCycleID: id })
        ])

        return res.status(200).json({
            success: true,
            data: {
                cycleId: id,
                cycleName: cycle.name,
                status: cycle.status,
                total,
                selfPending,
                managerPending,
                hrPending,
                approved,
                rejected,
                completionRate: total > 0 ? parseFloat(((approved / total) * 100).toFixed(1)) : 0
            }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}
