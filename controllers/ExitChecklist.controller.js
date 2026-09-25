import { ExitChecklist, letterKeyForItem } from '../models/ExitChecklist.model.js';
import { Resignation } from '../models/Resignation.model.js';
import { HumanResources } from '../models/HR.model.js';
import { Employee } from '../models/Employee.model.js';
import { AssetAssignment } from '../models/AssetAssignment.model.js';
import { performAssetReturn } from '../utils/assetReturnCore.js';
import { guardOrgScope, resolveScopedOrgIds } from '../utils/orgScopeGuard.js';
import { logAction } from '../utils/logger.js';

// ─── helpers ──────────────────────────────────────────────────────────────────

const getAllowedOrgIDs = async (req) => {
    if (req.Role === 'Admin') return null;
    // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
    return [...(await resolveScopedOrgIds(req))];
};

// ─── Get checklist by resignation ─────────────────────────────────────────────

/**
 * GET /api/v1/exit-checklist/by-resignation/:resignationId
 */
export const HandleGetChecklistByResignation = async (req, res) => {
    try {
        const checklist = await ExitChecklist.findOne({ resignation: req.params.resignationId })
            .populate('employee', 'firstname lastname empCode organizationID')
            .populate('resignation', 'confirmedLastDay status')
            // §A4.1 / feedback_user_perspective_no_multiscreen_side_by_side: the context an
            // asset-bound item needs to render its "1 pending: AST-IT-0041 (Dell 5420, SN
            // X7…)" line comes back WITH the checklist itself, so the completion UI never
            // needs a second round trip (or a route change) just to show what is outstanding.
            .populate({
                path: 'items.assetAssignmentIDs',
                select: 'status returnedAt assetID',
                populate: { path: 'assetID', select: 'assetCode name make model serialNumber condition' },
            });

        if (!checklist) return res.status(404).json({ success: false, message: 'Checklist not found' });
        if (!(await guardOrgScope(req, res, checklist.organizationID))) return;

        return res.status(200).json({ success: true, data: checklist });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Get all checklists (HR/Admin) ───────────────────────────────────────────

/**
 * GET /api/v1/exit-checklist/all
 */
export const HandleGetAllChecklists = async (req, res) => {
    try {
        const allowedOrgIDs = await getAllowedOrgIDs(req);
        const query = allowedOrgIDs ? { organizationID: { $in: allowedOrgIDs } } : {};

        if (req.query.overallStatus) query.overallStatus = req.query.overallStatus;

        const checklists = await ExitChecklist.find(query)
            .populate('employee', 'firstname lastname empCode department designation organizationID')
            .populate('resignation', 'confirmedLastDay status reason')
            .populate('organizationID', 'name')
            .sort({ createdAt: -1 });

        return res.status(200).json({ success: true, data: checklists });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Update a single checklist item ──────────────────────────────────────────

/**
 * PATCH /api/v1/exit-checklist/update-item/:checklistId/:itemId
 * Body: { status, remarks }
 */
export const HandleUpdateChecklistItem = async (req, res) => {
    try {
        const { status, remarks } = req.body;
        if (!status) return res.status(400).json({ success: false, message: 'Status is required' });
        if (!['Pending', 'Completed', 'NA'].includes(status)) {
            return res.status(400).json({ success: false, message: 'status must be one of: Pending, Completed, NA' });
        }

        const checklist = await ExitChecklist.findById(req.params.checklistId);
        if (!checklist) return res.status(404).json({ success: false, message: 'Checklist not found' });
        if (!(await guardOrgScope(req, res, checklist.organizationID))) return;

        const item = checklist.items.id(req.params.itemId);
        if (!item) return res.status(404).json({ success: false, message: 'Item not found' });

        const actorId   = req.HRid || req.AdminId || req.userId;
        const actorType = req.Role === 'Admin' ? 'Admin' : 'HumanResources';

        // Resolve actor name
        let actorName = '';
        if (actorType === 'HumanResources') {
            const hr = await HumanResources.findById(actorId).select('firstname lastname');
            if (hr) actorName = `${hr.firstname} ${hr.lastname || ''}`.trim();
        }

        const wasCompleted = item.status === 'Completed';

        // ═══ Closing the "Mark N/A" loophole around the block below ═══
        // N/A means "this item doesn't apply" — that is factually false while a real open
        // AssetAssignment still sits against it. Without this check, HR could silently mark
        // "Laptop / Desktop Returned" N/A with the laptop still out, the checklist would reach
        // 'Completed' (N/A items are excluded from that computation — ExitChecklist.model.js's
        // pre-save hook), and HandleRelieveEmployee's checklist gate would wave the employee
        // through with the asset never returned and no recovery ever created — exactly the
        // §A1 failure this module exists to close, reopened through a side door.
        if (status === 'NA' && item.assetAssignmentIDs?.length) {
            const stillOpenCount = await AssetAssignment.countDocuments({
                _id: { $in: item.assetAssignmentIDs },
                status: { $in: ['issued', 'acknowledged'] },
            });
            if (stillOpenCount > 0) {
                return res.status(400).json({
                    success: false,
                    message: `This item has ${stillOpenCount} asset(s) still outstanding — return or waive them (mark Completed) instead of N/A`,
                });
            }
        }

        // ═══ Asset-bound items: ticking Completed PERFORMS the return (§A4.1) ═══
        // Same rule as the letter binding below — the tick is the action, not a claim that
        // someone already did it by hand. Ticking with assets still outstanding must not be
        // silently blocked (the item just never completes) or silently allowed (data loss) —
        // the caller must supply, per outstanding assignment, either a recoveryAmount or an
        // explicit `{ waiveRecovery: true, waiveReason }`, and that decision is what actually
        // gets recorded.
        if (status === 'Completed' && !wasCompleted && item.assetAssignmentIDs?.length) {
            const openAssignments = await AssetAssignment.find({
                _id: { $in: item.assetAssignmentIDs },
                status: { $in: ['issued', 'acknowledged'] },
            }).select('_id assetID');

            if (openAssignments.length) {
                const decisions = Array.isArray(req.body.assetReturns) ? req.body.assetReturns : [];
                const decisionByAssignment = new Map(decisions.map(d => [String(d.assignmentID), d]));
                const missing = openAssignments.filter(a => !decisionByAssignment.has(String(a._id)));
                if (missing.length) {
                    return res.status(400).json({
                        success: false,
                        message: 'Outstanding assets must be returned or explicitly waived before completing this item',
                        data: { pendingAssignmentIDs: missing.map(a => a._id) },
                    });
                }
                const invalid = openAssignments.find(a => {
                    const d = decisionByAssignment.get(String(a._id));
                    return !(Number(d.recoveryAmount) > 0) && !d.waiveRecovery;
                });
                if (invalid) {
                    return res.status(400).json({ success: false, message: 'Each outstanding asset needs either a recoveryAmount or an explicit waiveRecovery + waiveReason' });
                }

                const returnResults = [];
                for (const a of openAssignments) {
                    const d = decisionByAssignment.get(String(a._id));
                    try {
                        const { asset } = await performAssetReturn({
                            assetID: a.assetID, actorID: actorId, actorModel: actorType,
                            returnCondition: d.returnCondition, note: d.note, outcome: d.outcome || 'in_stock',
                            recoveryAmount: d.recoveryAmount, recoveryReason: d.recoveryReason,
                            waiveRecovery: !!d.waiveRecovery, waiveReason: d.waiveReason,
                        });
                        logAction(req, 'UPDATE', 'Asset', asset._id, 'Asset', { status: 'assigned' }, { status: asset.status }, `Asset ${asset.assetCode} returned via exit checklist item "${item.itemName}"`);
                        returnResults.push({ assignmentID: a._id, ok: true });
                    } catch (e) {
                        returnResults.push({ assignmentID: a._id, ok: false, error: e.message });
                    }
                }
                const failed = returnResults.filter(r => !r.ok);
                if (failed.length) {
                    return res.status(409).json({ success: false, message: 'Some assets could not be returned — item not completed', data: { returnResults } });
                }
            }
        }

        item.status          = status;
        item.remarks         = remarks || item.remarks;
        item.completedBy     = actorId;
        item.completedByType = actorType;
        item.completedByName = actorName;
        item.completedAt     = status === 'Completed' ? new Date() : null;

        await checklist.save(); // pre-save hook recomputes overallStatus

        logAction(req, 'UPDATE', 'ExitChecklist', checklist._id, 'ExitChecklist',
            { itemId: item._id, status: 'Pending' }, { status }, `Checklist item "${item.itemName}" updated`);

        // ═══ "Relieving Letter Issued" now MEANS a letter was issued ═══
        //
        // These two items shipped as bare booleans: ticking one asserted that a letter had
        // been produced somewhere outside the system, and nothing checked. Now the tick
        // issues the real letter, stores it against the employee, and links it back to the
        // item — so the exit checklist and the document vault cannot disagree.
        //
        // Guarded on the transition, not the state: re-saving a remark on an
        // already-completed item must not issue a second numbered copy. (The trigger
        // service is idempotent on `triggerSourceID` too — this is the cheaper first gate.)
        // The exit letters print a REAL last working day, and the shipped relieving letter
        // makes it a required field. It comes off the resignation this checklist belongs
        // to — inventing "today" here would put a wrong date on a legal document, and
        // omitting it makes the auto-issue fail validation every single time.
        const exitPromptValues = async () => {
            let lastWorkingDay = null;
            try {
                const resignation = await Resignation.findById(checklist.resignation)
                    .select('confirmedLastDay proposedLastDay relievingDate').lean();
                lastWorkingDay = resignation?.relievingDate
                    || resignation?.confirmedLastDay
                    || resignation?.proposedLastDay
                    || null;
            } catch { /* fall through — the trigger reports the missing field */ }
            // Spread-if-present rather than setting keys to undefined: an undefined value
            // is still a PRESENT key to the prompt validator, so it would read as "answered
            // with nothing" instead of "not answered".
            return lastWorkingDay
                ? { last_working_day: lastWorkingDay, relieving_date: lastWorkingDay, effective_date: lastWorkingDay }
                : {};
        };

        const letterKey = letterKeyForItem(item.toObject ? item.toObject() : item);
        if (letterKey && status === 'Completed' && !wasCompleted && !item.issuedLetterID) {
            try {
                const { issueLetterByKey } = await import('../services/LetterTrigger.service.js');
                // `relieving` has a SECOND issuance path: HandleRelieveEmployee
                // (Resignation.controller.js) fires it directly off `employee.relieved`,
                // keyed on `resignation._id`. Idempotency is keyed on `(triggerSourceID,
                // letterTypeKey)`, so if this item used `checklist._id` the two paths would
                // never see each other and a normal exit (tick this item, then relieve)
                // would mint TWO numbered Relieving Letters. Using the same resignation
                // `_id` here makes both paths agree, in either order. Every other key
                // (e.g. `experience`, which has no other issuance path) keeps `checklist._id`.
                const letterSourceID = letterKey === 'relieving' ? checklist.resignation : checklist._id;
                const result = await issueLetterByKey({
                    letterTypeKey: letterKey,
                    employeeID: checklist.employee,
                    organizationID: checklist.organizationID,
                    sourceID: letterSourceID,
                    triggerEvent: 'exit.checklist.completed',
                    promptValues: await exitPromptValues(),
                    actorId, actorType: actorType === 'Admin' ? 'Admin' : 'HR', role: req.Role,
                });
                if (result?.letterID) {
                    item.issuedLetterID = result.letterID;
                    await checklist.save();
                }
            } catch (_) { /* non-fatal — ticking the item must still succeed */ }
        }

        // ── Whole checklist finished: fire the lifecycle trigger (non-fatal) ──
        // `overallStatus` was just recomputed by the model's pre-save hook.
        if (checklist.overallStatus === 'Completed') {
            try {
                const { runTrigger } = await import('../services/LetterTrigger.service.js');
                await runTrigger({
                    event: 'exit.checklist.completed',
                    employeeID: checklist.employee,
                    organizationID: checklist.organizationID,
                    sourceID: checklist._id,
                    promptValues: await exitPromptValues(),
                    actorId, actorType: actorType === 'Admin' ? 'Admin' : 'HR', role: req.Role,
                });
            } catch (_) { /* non-fatal */ }
        }

        // Same populate as HandleGetChecklistByResignation — without it, the response would
        // silently drop every item's asset/letter context back to bare ObjectIds, and the
        // Redux slice replaces `activeChecklist` wholesale with THIS response (upsertChecklist),
        // losing the enriched detail for every OTHER item on screen, not just this one.
        await checklist.populate({
            path: 'items.assetAssignmentIDs',
            select: 'status returnedAt assetID',
            populate: { path: 'assetID', select: 'assetCode name make model serialNumber condition' },
        });

        return res.status(200).json({ success: true, message: 'Checklist item updated', data: checklist });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Add custom item to checklist ─────────────────────────────────────────────

/**
 * POST /api/v1/exit-checklist/add-item/:checklistId
 * Body: { department, itemName }
 */
export const HandleAddChecklistItem = async (req, res) => {
    try {
        const { department, itemName } = req.body;
        if (!department || !itemName) {
            return res.status(400).json({ success: false, message: 'Department and item name are required' });
        }

        const checklist = await ExitChecklist.findById(req.params.checklistId);
        if (!checklist) return res.status(404).json({ success: false, message: 'Checklist not found' });
        if (!(await guardOrgScope(req, res, checklist.organizationID))) return;

        checklist.items.push({ department, itemName, status: 'Pending' });
        await checklist.save();
        await checklist.populate({
            path: 'items.assetAssignmentIDs',
            select: 'status returnedAt assetID',
            populate: { path: 'assetID', select: 'assetCode name make model serialNumber condition' },
        });

        return res.status(200).json({ success: true, message: 'Item added', data: checklist });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Remove item from checklist ───────────────────────────────────────────────

/**
 * DELETE /api/v1/exit-checklist/remove-item/:checklistId/:itemId
 */
export const HandleRemoveChecklistItem = async (req, res) => {
    try {
        const checklist = await ExitChecklist.findById(req.params.checklistId);
        if (!checklist) return res.status(404).json({ success: false, message: 'Checklist not found' });
        if (!(await guardOrgScope(req, res, checklist.organizationID))) return;

        checklist.items = checklist.items.filter(i => i._id.toString() !== req.params.itemId);
        await checklist.save();
        await checklist.populate({
            path: 'items.assetAssignmentIDs',
            select: 'status returnedAt assetID',
            populate: { path: 'assetID', select: 'assetCode name make model serialNumber condition' },
        });

        return res.status(200).json({ success: true, message: 'Item removed', data: checklist });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
