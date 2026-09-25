import { Asset } from '../models/Asset.model.js'
import { AssetAssignment } from '../models/AssetAssignment.model.js'
import { resyncEmployeeMutableFFS } from './ffsEngine.js'

/**
 * The only statuses a RETURN can leave the physical asset in — 'assigned' is what it was
 * (returning ends that), 'retired' is a separate lifecycle action (PATCH /:id/retire).
 */
export const RETURN_OUTCOMES = ['in_stock', 'under_repair', 'lost', 'disposed']

export class AssetReturnError extends Error {
    constructor(message, status = 400) {
        super(message)
        this.status = status
    }
}

/**
 * Core return transition, shared by Asset.controller.js's `POST /:id/return` (HTTP) and
 * ExitChecklist.controller.js's item-completion handler (§A4.1 — "ticking the item performs
 * the return, same handler as POST /:id/return"). Assumes the caller has already resolved
 * org-scope/permission — this function only does the state transition.
 *
 * `outcome` is an EXPLICIT caller choice, never inferred from `recoveryAmount` — a scratched
 * asset might carry ₹0 recovery and still need repair, and a lost asset was never physically
 * handed back at all.
 */
export const performAssetReturn = async ({
    assetID, actorID, actorModel, returnCondition, note, outcome = 'in_stock',
    recoveryAmount, recoveryReason, waiveRecovery, waiveReason,
}) => {
    if (!RETURN_OUTCOMES.includes(outcome)) {
        throw new AssetReturnError(`outcome must be one of: ${RETURN_OUTCOMES.join(', ')}`)
    }
    const asset = await Asset.findById(assetID)
    if (!asset) throw new AssetReturnError('Asset not found', 404)
    if (!asset.currentAssignmentID) throw new AssetReturnError('This asset has no open assignment')

    const assignment = await AssetAssignment.findById(asset.currentAssignmentID)
    if (!assignment) throw new AssetReturnError('Open assignment record not found', 404)

    assignment.returnedAt = new Date()
    assignment.returnedTo = actorID
    assignment.returnedToModel = actorModel
    assignment.returnCondition = returnCondition || ""
    assignment.returnNote = note || ""
    assignment.status = outcome === 'lost' ? 'lost' : (recoveryAmount > 0 ? 'damaged' : 'returned')
    if (recoveryAmount > 0) {
        assignment.recoveryAmount = Number(recoveryAmount)
        assignment.recoveryStatus = 'pending'
        assignment.recoveryReason = recoveryReason || ""
    } else if (waiveRecovery) {
        assignment.recoveryStatus = 'waived'
        assignment.recoveryReason = waiveReason || ""
    }
    await assignment.save()

    asset.status = outcome
    asset.assignedTo = null
    asset.currentAssignmentID = null
    if (returnCondition) asset.condition = returnCondition
    await asset.save()

    // Keep any Draft/On-Hold F&F for this employee in sync THE MOMENT a recovery is created —
    // otherwise an F&F drafted before this return simply never mentions it (§A1's own
    // motivating case: "a ₹80,000 laptop walks out and F&F settles clean") until HR remembers
    // to click Recalculate by hand. Non-fatal: a sync failure must never fail the return itself.
    try { await resyncEmployeeMutableFFS(assignment.employeeID) } catch (_) { /* non-fatal */ }

    return { asset, assignment }
}
