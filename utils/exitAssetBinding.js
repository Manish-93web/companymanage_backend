import { AssetAssignment } from '../models/AssetAssignment.model.js'
import { assetCategoryForItem } from '../models/ExitChecklist.model.js'

/**
 * Stamps `assetAssignmentIDs` onto each checklist item carrying (or legacy-name-resolving
 * to) an `assetCategoryCode`, from the leaver's currently OPEN custody assignments in that
 * category — Docs/ASSETS_HELPDESK_MODULE_PLAN.md §A4.1.
 *
 * Called at BOTH ExitChecklist generation sites in Resignation.controller.js so neither
 * drifts from the other. Returns a NEW items array (does not mutate the input) — items with
 * no asset binding pass through unchanged.
 */
export const bindOpenAssetAssignmentsToChecklistItems = async (items, employeeID, organizationID) => {
    if (!items.some(assetCategoryForItem)) return items

    const openAssignments = await AssetAssignment
        .find({ employeeID, organizationID, status: { $in: ['issued', 'acknowledged'] } })
        .populate({ path: 'assetID', select: 'categoryCode' })

    return items.map((item) => {
        const category = assetCategoryForItem(item)
        if (!category) return item
        const matched = openAssignments.filter((a) => a.assetID?.categoryCode === category)
        return matched.length ? { ...item, assetAssignmentIDs: matched.map((a) => a._id) } : item
    })
}
