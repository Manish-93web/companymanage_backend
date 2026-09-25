import { FullFinalSettlement } from '../models/FullFinalSettlement.model.js';
import { Employee } from '../models/Employee.model.js';
import { Resignation } from '../models/Resignation.model.js';
import { AssetAssignment } from '../models/AssetAssignment.model.js';
import { guardOrgScope, resolveScopedOrgIds } from '../utils/orgScopeGuard.js';
import { logAction } from '../utils/logger.js';
import { calculateAndSaveFFS } from '../utils/ffsEngine.js';

// ─── helpers ──────────────────────────────────────────────────────────────────

const getAllowedOrgIDs = async (req) => {
    if (req.Role === 'Admin') return null;
    // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
    return [...(await resolveScopedOrgIds(req))];
};

const FFS_ERROR_STATUS = {
    NOT_FOUND: 404,
    INVALID_STATUS: 400,
    ALREADY_LOCKED: 400,
    CONCURRENT_CHANGE: 409,
};

// ─── Calculate & draft F&F ────────────────────────────────────────────────────

/**
 * POST /api/v1/full-final/calculate/:resignationId
 * Auto-calculates F&F from:
 *   - Last salary on record
 *   - EL balance
 *   - Gratuity (if ≥ 5 years)
 *   - Pending loan recovery
 *   - Notice period recovery / payout
 * Creates or updates the Draft F&F document.
 */
export const HandleCalculateFFS = async (req, res) => {
    try {
        const actorId   = req.HRid || req.AdminId || req.userId;
        const actorType = req.Role === 'Admin' ? 'Admin' : 'HumanResources';

        // calculateAndSaveFFS loads the Resignation purely by id and performs no
        // authorization of its own — without this, any HR holding FFS_APPROVE could
        // compute/overwrite a Draft F&F (gratuity, notice-pay, loan recovery) for an
        // employee in a different organization by supplying its resignationId.
        const resignationForScope = await Resignation.findById(req.params.resignationId).select('organizationID').lean();
        if (!resignationForScope) return res.status(404).json({ success: false, message: 'Resignation not found' });
        if (!(await guardOrgScope(req, res, resignationForScope.organizationID))) return;

        const { ffs, created } = await calculateAndSaveFFS(req.params.resignationId, { actorId, actorType });

        logAction(req, created ? 'CREATE' : 'UPDATE', 'FullFinalSettlement', ffs._id, 'FullFinalSettlement',
            {}, { earnings: ffs.earnings, deductions: ffs.deductions }, 'F&F calculated');

        return res.status(200).json({ success: true, message: 'F&F calculated successfully', data: ffs });
    } catch (error) {
        const status = FFS_ERROR_STATUS[error.code] || 500;
        return res.status(status).json({ success: false, message: error.code ? error.message : 'Internal Server Error', error: error.message });
    }
};

// ─── Get F&F by resignation ───────────────────────────────────────────────────

/**
 * GET /api/v1/full-final/by-resignation/:resignationId
 */
export const HandleGetFFSByResignation = async (req, res) => {
    try {
        const ffs = await FullFinalSettlement.findOne({ resignation: req.params.resignationId })
            .populate('employee', 'firstname lastname empCode organizationID joiningDate bankAccountNumber bankName')
            .populate('resignation', 'confirmedLastDay status noticePeriodDays submittedDate reason');

        if (!ffs) return res.status(404).json({ success: false, message: 'F&F Settlement not found' });
        if (!(await guardOrgScope(req, res, ffs.organizationID))) return;

        // GRIEVANCE_MODULE_PLAN.md §8 — an ADVISORY only, same non-blocking pattern this
        // file's own `employeeAcknowledgedAt` uses: a count HR should know before Mark Paid,
        // never a gate on it (that gate already lives one step earlier, at Relieve, per the
        // exit-checklist's own hard block — this is deliberately NOT a second one). Counts
        // BOTH directions: cases the leaver raised (still their own open concern) and cases
        // naming them as the subject (`againstEmployee`, still under investigation) — either
        // is worth a human glance before the final payout.
        let openGrievanceCount = 0
        try {
            const { Grievance } = await import('../models/Grievance.model.js')
            const grievanceMatch = {
                organizationID: ffs.organizationID,
                status: { $nin: ['resolved', 'closed', 'withdrawn'] },
                $or: [{ raisedForEmployee: ffs.employee?._id || ffs.employee }, { againstEmployee: ffs.employee?._id || ffs.employee }],
            }
            // Same entitlement rule /list applies to its own confidentialHidden count (§4.3) —
            // this is only a NUMBER (never names/details), but a POSH-class case's mere
            // existence is still not this viewer's to see unless they hold the key or are Admin.
            const entitled = !!req.AdminId || (req.userPermissions || []).includes('GRIEVANCE_CONFIDENTIAL')
            if (!entitled) grievanceMatch.isConfidential = { $ne: true }
            openGrievanceCount = await Grievance.countDocuments(grievanceMatch)
        } catch { /* advisory only — never fail the F&F fetch over it */ }

        const payload = ffs.toObject()
        payload.openGrievanceCount = openGrievanceCount

        return res.status(200).json({ success: true, data: payload });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Get all F&F settlements ──────────────────────────────────────────────────

/**
 * GET /api/v1/full-final/all
 */
export const HandleGetAllFFS = async (req, res) => {
    try {
        const allowedOrgIDs = await getAllowedOrgIDs(req);
        const query = allowedOrgIDs ? { organizationID: { $in: allowedOrgIDs } } : {};
        if (req.query.status) query.status = req.query.status;

        const settlements = await FullFinalSettlement.find(query)
            .populate('employee', 'firstname lastname empCode department designation organizationID')
            .populate('resignation', 'confirmedLastDay status reason submittedDate')
            .populate('organizationID', 'name')
            .sort({ createdAt: -1 });

        return res.status(200).json({ success: true, data: settlements });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Update F&F (manual line adjustments) ────────────────────────────────────

/**
 * PATCH /api/v1/full-final/update/:id
 * HR can add/remove/modify earnings and deductions manually before submitting for approval.
 */
export const HandleUpdateFFS = async (req, res) => {
    try {
        const ffs = await FullFinalSettlement.findById(req.params.id);
        if (!ffs) return res.status(404).json({ success: false, message: 'F&F not found' });
        if (!(await guardOrgScope(req, res, ffs.organizationID))) return;
        if (['Approved', 'Paid'].includes(ffs.status)) {
            return res.status(400).json({ success: false, message: `Cannot modify an ${ffs.status} settlement` });
        }

        const { earnings, deductions, remarks, paymentMode, lastWorkingDay } = req.body;

        if (earnings)       ffs.earnings       = earnings;
        if (deductions)     ffs.deductions      = deductions;
        if (remarks)        ffs.remarks         = remarks;
        if (paymentMode)    ffs.paymentMode     = paymentMode;
        if (lastWorkingDay) ffs.lastWorkingDay  = new Date(lastWorkingDay);

        await ffs.save(); // pre-save recomputes totals

        return res.status(200).json({ success: true, message: 'F&F updated', data: ffs });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Submit for approval ──────────────────────────────────────────────────────

/**
 * PATCH /api/v1/full-final/submit/:id
 */
export const HandleSubmitFFSForApproval = async (req, res) => {
    try {
        const ffs = await FullFinalSettlement.findById(req.params.id);
        if (!ffs) return res.status(404).json({ success: false, message: 'F&F not found' });
        if (!(await guardOrgScope(req, res, ffs.organizationID))) return;
        if (ffs.status !== 'Draft') {
            return res.status(400).json({ success: false, message: `F&F is already ${ffs.status}` });
        }

        ffs.status = 'Pending-Approval';
        await ffs.save();

        return res.status(200).json({ success: true, message: 'F&F submitted for approval', data: ffs });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Approve F&F ──────────────────────────────────────────────────────────────

/**
 * PATCH /api/v1/full-final/approve/:id
 */
export const HandleApproveFFS = async (req, res) => {
    try {
        const ffs = await FullFinalSettlement.findById(req.params.id);
        if (!ffs) return res.status(404).json({ success: false, message: 'F&F not found' });
        if (!(await guardOrgScope(req, res, ffs.organizationID))) return;
        if (!['Draft', 'Pending-Approval', 'On-Hold'].includes(ffs.status)) {
            return res.status(400).json({ success: false, message: `Cannot approve a ${ffs.status} settlement` });
        }

        const actorId   = req.HRid || req.AdminId || req.userId;
        const actorType = req.Role === 'Admin' ? 'Admin' : 'HumanResources';

        ffs.status         = 'Approved';
        ffs.approvedBy     = actorId;
        ffs.approvedByType = actorType;
        ffs.approvedAt     = new Date();
        if (req.body.remarks) ffs.remarks = req.body.remarks;
        await ffs.save();

        logAction(req, 'UPDATE', 'FullFinalSettlement', ffs._id, 'FullFinalSettlement',
            { status: 'Pending-Approval' }, { status: 'Approved' }, 'F&F approved');

        // Approval IS the PAYROLL_*-permissioned acceptance §A4.3 requires — consume exactly
        // the pending recoveries THIS settlement's deductions were built from (not every
        // currently-pending recovery for the employee, which could include ones opened after
        // this draft was calculated). Non-fatal: an asset-side failure must not un-approve F&F.
        if (ffs.assetRecoveryAssignmentIDs?.length) {
            try {
                await AssetAssignment.updateMany(
                    { _id: { $in: ffs.assetRecoveryAssignmentIDs }, recoveryStatus: 'pending' },
                    { $set: { recoveryStatus: 'recovered_ffs', recoveryRef: String(ffs._id) } }
                );
            } catch (_) { /* non-fatal — F&F approval must still succeed */ }
        }

        return res.status(200).json({ success: true, message: 'F&F approved', data: ffs });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Mark as Paid ─────────────────────────────────────────────────────────────

/**
 * PATCH /api/v1/full-final/mark-paid/:id
 * Body: { paymentDate, paymentMode, paymentReference, documents }
 */
export const HandleMarkFFSPaid = async (req, res) => {
    try {
        const { paymentDate, paymentMode, paymentReference, documents } = req.body;
        const ffs = await FullFinalSettlement.findById(req.params.id)
            .populate('resignation', 'employee');

        if (!ffs) return res.status(404).json({ success: false, message: 'F&F not found' });
        if (!(await guardOrgScope(req, res, ffs.organizationID))) return;
        if (ffs.status !== 'Approved') {
            return res.status(400).json({ success: false, message: 'F&F must be Approved before marking as Paid' });
        }

        ffs.status           = 'Paid';
        ffs.paymentDate      = paymentDate ? new Date(paymentDate) : new Date();
        ffs.settlementDate   = ffs.paymentDate;
        if (paymentMode)      ffs.paymentMode      = paymentMode;
        if (paymentReference) ffs.paymentReference = paymentReference;
        if (documents)        ffs.documents        = { ...(ffs.documents?.toObject?.() ?? {}), ...documents };
        await ffs.save();

        // Final employee status update — zero out comp-off balance (encashed in F&F)
        await Employee.findByIdAndUpdate(ffs.employee, {
            separationStatus: 'Settled',
            compOffBalance: 0
        });

        logAction(req, 'UPDATE', 'FullFinalSettlement', ffs._id, 'FullFinalSettlement',
            { status: 'Approved' }, { status: 'Paid', paymentDate: ffs.paymentDate }, 'F&F payment marked');

        // ── Auto-issue any letter bound to ffs.settled (non-fatal) ──
        // The settlement is already paid and recorded; a letter failure must not report a
        // completed payment as an error.
        try {
            const { runTrigger } = await import('../services/LetterTrigger.service.js');
            await runTrigger({
                event: 'ffs.settled',
                employeeID: ffs.employee,
                organizationID: ffs.organizationID,
                sourceID: ffs._id,
                // `last_working_day` is REQUIRED by the shipped `ffs_statement` type, and
                // omitting it made this trigger fail on every settlement, silently — the
                // same defect the `relieving` letter had (plan §2, A4). The FFS record
                // carries the date already; it just was not being passed.
                // Spread-if-present, never `undefined`: a present-but-undefined key reads
                // to the prompt validator as "answered with nothing", not "not answered".
                promptValues: {
                    effective_date: ffs.settlementDate || ffs.paymentDate,
                    ...(ffs.lastWorkingDay ? { last_working_day: ffs.lastWorkingDay } : {}),
                },
                actorId: req.HRid || req.AdminId,
                actorType: req.AdminId ? 'Admin' : 'HR',
                role: req.Role,
            });
        } catch (_) { /* non-fatal — a letter must never fail the settlement */ }

        return res.status(200).json({ success: true, message: 'F&F marked as Paid', data: ffs });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Put on hold ──────────────────────────────────────────────────────────────

/**
 * PATCH /api/v1/full-final/hold/:id
 */
export const HandleHoldFFS = async (req, res) => {
    try {
        const ffs = await FullFinalSettlement.findById(req.params.id);
        if (!ffs) return res.status(404).json({ success: false, message: 'F&F not found' });
        if (!(await guardOrgScope(req, res, ffs.organizationID))) return;
        if (['Paid'].includes(ffs.status)) {
            return res.status(400).json({ success: false, message: 'Cannot hold a Paid settlement' });
        }

        ffs.status  = 'On-Hold';
        ffs.remarks = req.body.remarks || ffs.remarks;
        await ffs.save();

        return res.status(200).json({ success: true, message: 'F&F put on hold', data: ffs });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Employee: get own F&F ────────────────────────────────────────────────────

/**
 * GET /api/v1/full-final/my
 * Employee views their own F&F settlement (if generated).
 */
export const HandleEmployeeGetMyFFS = async (req, res) => {
    try {
        const employeeId = req.EMid || req.userId;
        const ffs = await FullFinalSettlement.findOne({ employee: employeeId })
            .populate('resignation', 'confirmedLastDay status reason submittedDate');

        if (!ffs) return res.status(404).json({ success: false, message: 'No F&F settlement found' });

        return res.status(200).json({ success: true, data: ffs });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Employee: acknowledge own F&F ────────────────────────────────────────────

/**
 * PATCH /api/v1/full-final/acknowledge/:id
 * Employee self-service: type full name + confirm. Informational only — see the
 * `employeeAcknowledgedAt` field comment on the model for why this never blocks Mark Paid.
 * Gated to Approved/Paid only — the figures must be final before an employee signs off on them.
 */
export const HandleAcknowledgeFFS = async (req, res) => {
    try {
        const employeeId = req.EMid || req.userId;
        const ffs = await FullFinalSettlement.findById(req.params.id);
        if (!ffs) return res.status(404).json({ success: false, message: 'F&F not found' });
        if (String(ffs.employee) !== String(employeeId)) {
            return res.status(403).json({ success: false, message: 'This settlement does not belong to you' });
        }
        if (!['Approved', 'Paid'].includes(ffs.status)) {
            return res.status(400).json({ success: false, message: 'F&F must be Approved before you can acknowledge it' });
        }
        if (ffs.employeeAcknowledgedAt) {
            return res.status(400).json({ success: false, message: 'Already acknowledged' });
        }

        const acknowledgedName = (req.body.acknowledgedName || '').trim();
        if (!acknowledgedName) {
            return res.status(400).json({ success: false, message: 'Type your full name to acknowledge' });
        }

        ffs.employeeAcknowledgedAt   = new Date();
        ffs.employeeAcknowledgedName = acknowledgedName;
        ffs.employeeAcknowledgedIP   = req.ip || req.headers['x-forwarded-for'] || null;
        await ffs.save();

        logAction(req, 'UPDATE', 'FullFinalSettlement', ffs._id, 'FullFinalSettlement',
            {}, { employeeAcknowledgedAt: ffs.employeeAcknowledgedAt }, `F&F acknowledged by employee as "${acknowledgedName}"`);

        return res.status(200).json({ success: true, message: 'F&F acknowledged', data: ffs });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
