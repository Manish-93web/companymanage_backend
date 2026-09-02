import { Designation } from "../models/Designation.model.js"
import { Employee } from "../models/Employee.model.js"
import { Organization } from "../models/Organization.model.js"
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds } from "../utils/hierarchy.js"
import { validateParentEntity, getDesignationDescendantIds } from "../utils/hierarchyHelpers.js"
import { createOrgEntity } from "../utils/orgEntityFactory.js"
import { validateOrgMove } from "../utils/orgEntityMove.js"
import { logAction } from "../utils/logger.js"
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js"
import { PUNCH_MODE_INHERIT, PUNCH_MODE_INHERIT_VALUES } from "../config/enums.js"

// See Department.controller.js for the same helper — Admin → null (full access),
// HR/Mgr → own ORGID + descendants. Lets a parent-org HR manage a child org's masters.
const getAccessibleOrgIDSet = async (req) => {
    if (req.Role === "Admin") return null
    if (!req.ORGID && !(req.scopeOrganizationIDs?.length)) return new Set()
    // Own org + descendants UNIONED with any explicit multi-org grant — see
    // Department.controller.js for the same helper.
    return await resolveScopedOrgIds(req)
}

export const HandleCreateDesignation = async (req, res) => {
    try {
        const { name, description, isSystemDefault, ot_enabled, photoRequired, punchMode, code, parentDesignation, leavePlanID, organizationID } = req.body
        if (!name) return res.status(400).json({ success: false, message: "Designation Name is required (HR)" })
        if (!description) return res.status(400).json({ success: false, message: "Description is required (HR)" })

        // Only Admin can create system defaults
        const isSystem = (isSystemDefault === true || isSystemDefault === "true") && req.Role === "Admin";

        // Org resolution + scope check (mirrors Department.controller.js)
        let targetOrgID = null
        if (!isSystem) {
            const allowedOrgs = await getAccessibleOrgIDSet(req)
            const requestedOrgID = organizationID || req.ORGID
            if (!requestedOrgID) {
                return res.status(400).json({ success: false, message: "Organization ID is required" })
            }
            if (allowedOrgs && !allowedOrgs.has(requestedOrgID.toString())) {
                return res.status(403).json({ success: false, message: "Picked organization is outside your scope" })
            }
            targetOrgID = requestedOrgID
        }

        const result = await createOrgEntity(Designation,
            {
                name, description, code, organizationID: targetOrgID, isSystemDefault: isSystem, parent: parentDesignation,
                extraFields: {
                    ot_enabled: typeof ot_enabled === 'boolean' ? ot_enabled : false,
                    leavePlanID: leavePlanID || null,
                    photoRequired: photoRequired || "Inherit",
                    punchMode: punchMode || PUNCH_MODE_INHERIT,
                },
            },
            { parentField: "parentDesignation", label: "Designation" })
        if (!result.ok) return res.status(400).json({ success: false, message: result.message })

        logAction(req, "CREATE", "Designation", result.entity._id, "Designation", {}, result.entity.toObject(), `Designation "${name}" created`)
        return res.status(200).json({ success: true, message: "Designation created successfully", data: result.entity, type: "CreateDesignation" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}

export const HandleAllDesignations = async (req, res) => {
    try {
        let query = {};
        
        if (req.query.type === 'system') {
            query = { isSystemDefault: true };
        } else if (req.Role === "Admin" && (req.query.organizationID || req.query.orgId)) {
            // Admin filtering to one org. This branch used to be missing entirely — the
            // Admin case below short-circuited to `query = {}` BEFORE ever reading
            // organizationID, so the param was silently ignored and the caller got every
            // org's designations back. Same descendant/ancestor rollup as
            // Department.controller.js — see the note there for why ancestors matter.
            const manualOrgId = req.query.organizationID || req.query.orgId;
            const descendantIds = await fetchDescendantOrganizationIds(manualOrgId);
            const ancestorIds = req.query.includeAncestors === 'true'
                ? await fetchAncestorOrganizationIds(manualOrgId)
                : [];
            query = { organizationID: { $in: [manualOrgId, ...descendantIds, ...ancestorIds] } };
        } else if (req.Role === "Admin") {
            query = {};
        } else {
            // Standard User (HR/Employee) or Admin (with target organizationID)
            // 1. Get current Org ID or target Org ID from query
            const targetOrgID = req.query.organizationID || req.ORGID;

            if (!targetOrgID) {
                if (req.Role === "Admin") {
                    query = {};
                } else {
                    return res.status(400).json({ success: false, message: "Organization ID is required" });
                }
            } else {
                // 2. Find all ancestor Org IDs
                const ancestorOrgIDs = [targetOrgID];
                let currentOrg = await Organization.findById(targetOrgID);
                
                while (currentOrg && currentOrg.parentOrganization) {
                    ancestorOrgIDs.push(currentOrg.parentOrganization);
                    currentOrg = await Organization.findById(currentOrg.parentOrganization);
                }
                
                // 3. Find all descendant Org IDs (downwards visibility)
                const descendantIDs = await fetchDescendantOrganizationIds(targetOrgID);
                
                // 4. Query: org-scoped only (ancestors + descendants). System defaults are
                // NOT auto-included — a fresh org starts empty and pulls them in explicitly
                // via "Import From Admin" (which creates org-owned copies). The ?type=system
                // branch above still feeds that import picker.
                query = {
                    organizationID: { $in: [...new Set([...ancestorOrgIDs, ...descendantIDs].map(id => id.toString()))] }
                };
            }
        }

        const list = await Designation.find(query)
            .populate("employees", "firstname lastname email")
            .populate("organizationID", "name organizationType parentOrganization")
            .populate("leavePlanID", "name isDefault isActive")
            .select("name description organizationID ot_enabled parentDesignation code photoRequired punchMode isSystemDefault leavePlanID")
        return res.status(200).json({ success: true, message: "All designations retrieved successfully", data: list, type: "AllDesignations" })
    } catch (error) {
        // console.error("Error in HandleAllDesignations:", error);
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}

export const HandleDesignation = async (req, res) => {
    try {
        const { designationID } = req.params
        const allowedOrgs = await getAccessibleOrgIDSet(req)
        const query = allowedOrgs
            ? { _id: designationID, organizationID: { $in: [...allowedOrgs] } }
            : { _id: designationID }
        const item = await Designation.findOne(query)
        if (!item) return res.status(404).json({ success: false, message: "Designation not found" })
        return res.status(200).json({ success: true, data: item, type: "GetDesignation" })
    } catch {
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}

export const HandleUpdateDesignation = async (req, res) => {
    try {
        const { designationID, UpdatedDesignation, employeeIDArray } = req.body
        const allowedOrgs = await getAccessibleOrgIDSet(req)
        const query = allowedOrgs
            ? { _id: designationID, organizationID: { $in: [...allowedOrgs] } }
            : { _id: designationID }
        const selected = await Designation.findOne(query)
        if (!selected) return res.status(404).json({ success: false, message: "Designation not found" })

        if (employeeIDArray) {
            const employees = selected.employees
            const SelectedEmployees = []
            const RejectedEmployees = []
            for (let i = 0; i < employeeIDArray.length; i++) {
                if (!employees.includes(employeeIDArray[i])) SelectedEmployees.push(employeeIDArray[i])
                else RejectedEmployees.push(employeeIDArray[i])
            }
            if (RejectedEmployees.length > 0) {
                return res.status(400).json({ success: false, message: `Some Employees Already Have ${selected.name} Designation`, EmployeeList: RejectedEmployees })
            }
            for (let i = 0; i < SelectedEmployees.length; i++) employees.push(SelectedEmployees[i])
            await Employee.updateMany({ _id: { $in: SelectedEmployees } }, { $set: { designation: designationID } })
            await selected.save()
            logAction(req, "UPDATE", "Designation", designationID, "Designation", {}, { addedEmployees: SelectedEmployees }, `Added ${SelectedEmployees.length} employee(s) to designation "${selected.name}"`)
            return res.status(200).json({ success: true, message: `Employees Added Successfully to ${selected.name} Designation`, data: selected, type: "DesignationEMUpdate" })
        }

        if (UpdatedDesignation && typeof UpdatedDesignation.ot_enabled !== 'undefined') {
            UpdatedDesignation.ot_enabled = !!UpdatedDesignation.ot_enabled;
        }

        // findByIdAndUpdate skips schema validators, so an out-of-enum punchMode would be
        // written straight to the document and then silently break the cascade. Validate here.
        if (UpdatedDesignation && typeof UpdatedDesignation.punchMode !== 'undefined'
            && !PUNCH_MODE_INHERIT_VALUES.includes(UpdatedDesignation.punchMode)) {
            return res.status(400).json({ success: false, message: `Invalid punchMode. Allowed: ${PUNCH_MODE_INHERIT_VALUES.join(', ')}` })
        }

        if (UpdatedDesignation && Object.prototype.hasOwnProperty.call(UpdatedDesignation, 'parentDesignation')) {
            const newParent = UpdatedDesignation.parentDesignation || null
            if (newParent) {
                const childCount = await Designation.countDocuments({ parentDesignation: designationID })
                if (childCount > 0) {
                    return res.status(400).json({ success: false, message: `Cannot make this designation a sub-designation — ${childCount} sub-designation(s) already depend on it` })
                }
                const check = await validateParentEntity(Designation, newParent, selected.organizationID, designationID, "parentDesignation", "Designation")
                if (!check.valid) return res.status(400).json({ success: false, message: check.message })
            }
        }

        // Org move — same rules as Department (see utils/orgEntityMove.js).
        let moveResult = { moved: false }
        if (UpdatedDesignation) {
            if (Object.prototype.hasOwnProperty.call(UpdatedDesignation, "organizationID")) {
                moveResult = await validateOrgMove(Designation, selected, UpdatedDesignation.organizationID, {
                    parentField: "parentDesignation",
                    employeeField: "designation",
                    label: "Designation",
                    allowedOrgs,
                })
                if (!moveResult.ok) return res.status(400).json({ success: false, message: moveResult.message })
                if (!moveResult.moved) delete UpdatedDesignation.organizationID
                else UpdatedDesignation.organizationID = moveResult.newOrgID
            }
            delete UpdatedDesignation.isSystemDefault
        }

        const updated = await Designation.findByIdAndUpdate(designationID, UpdatedDesignation, { new: true })

        if (moveResult.moved && moveResult.childIDs?.length) {
            await Designation.updateMany({ _id: { $in: moveResult.childIDs } }, { $set: { organizationID: moveResult.newOrgID } })
        }
        logAction(req, "UPDATE", "Designation", designationID, "Designation", selected.toObject(), UpdatedDesignation, `Designation "${selected.name}" updated`)
        return res.status(200).json({ success: true, message: "Designation updated successfully", data: updated, type: "DesignationUpdate" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}

export const HandleDeleteDesignation = async (req, res) => {
    try {
        const { designationID, employeeIDArray, action } = req.body
        if (action === "delete-designation") {
            const allowedOrgs = await getAccessibleOrgIDSet(req)
            const query = allowedOrgs
                ? { _id: designationID, organizationID: { $in: [...allowedOrgs] } }
                : { _id: designationID }
            const item = await Designation.findOne(query)
            if (!item) return res.status(404).json({ success: false, message: "Designation not found" })

            const childCount = await Designation.countDocuments({ parentDesignation: designationID })
            if (childCount > 0) {
                return res.status(400).json({ success: false, message: `Cannot delete — ${childCount} sub-designation(s) exist. Remove sub-designations first.` })
            }

            // Clear BOTH directions: the designation's own `employees` array and any
            // Employee still pointing back at it. The array can drift out of sync (an
            // employee's designation can be changed without the old designation's array
            // being pruned), and clearing only the array leaves those employees holding a
            // dangling ObjectId. The retired HandleDeleteDesignationForAdmin cleared by
            // back-reference; this keeps that behaviour on the shared route.
            await Employee.updateMany(
                { $or: [{ _id: { $in: item.employees } }, { designation: designationID }] },
                { $set: { designation: null } }
            )
            await Designation.findByIdAndDelete(designationID)
            logAction(req, "DELETE", "Designation", designationID, "Designation", item.toObject(), {}, `Designation "${item.name}" deleted`)
            return res.status(200).json({ success: true, message: "Designation deleted successfully", type: "DesignationDelete" })
        }
        if (action === "delete-employee") {
            const allowedOrgs = await getAccessibleOrgIDSet(req)
            const itemQuery = allowedOrgs
                ? { _id: designationID, organizationID: { $in: [...allowedOrgs] } }
                : { _id: designationID }
            const item = await Designation.findOne(itemQuery)
            if (!item) return res.status(404).json({ success: false, message: "Designation not found" })
            for (let i = 0; i < employeeIDArray.length; i++) item.employees.splice(item.employees.indexOf(employeeIDArray[i]), 1)
            await item.save()
            await Employee.updateMany({ _id: { $in: employeeIDArray } }, { $set: { designation: null } })
            logAction(req, "UPDATE", "Designation", designationID, "Designation", {}, { removedEmployees: employeeIDArray }, `Removed ${employeeIDArray.length} employee(s) from designation "${item.name}"`)
            return res.status(200).json({ success: true, message: "Employee removed successfully", type: "RemoveEmployeeDG" })
        }
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}

export const HandleDesignationTree = async (req, res) => {
    try {
        const targetOrgID = req.query.organizationID || req.ORGID
        let query = {}

        if (req.Role === "Admin" && !targetOrgID) {
            query = {}
        } else if (req.query.type === "system") {
            query = { isSystemDefault: true }
        } else {
            if (!targetOrgID) {
                return res.status(400).json({ success: false, message: "Organization ID is required" })
            }
            // Scope guard: same as Department tree — block cross-hierarchy reads for non-Admin.
            if (req.Role !== "Admin") {
                const allowedOrgs = await getAccessibleOrgIDSet(req)
                if (allowedOrgs && !allowedOrgs.has(targetOrgID.toString())) {
                    return res.status(403).json({ success: false, message: "Organization is outside your scope" })
                }
            }
            const ancestorOrgIDs = [targetOrgID]
            let currentOrg = await Organization.findById(targetOrgID).select("parentOrganization")
            while (currentOrg && currentOrg.parentOrganization) {
                ancestorOrgIDs.push(currentOrg.parentOrganization)
                currentOrg = await Organization.findById(currentOrg.parentOrganization).select("parentOrganization")
            }
            const descendantIDs = await fetchDescendantOrganizationIds(targetOrgID)
            // Org-scoped only — system defaults are opt-in via "Import From Admin" (see HandleAllDesignations).
            query = {
                organizationID: { $in: [...new Set([...ancestorOrgIDs, ...descendantIDs].map(id => id.toString()))] }
            }
        }

        const all = await Designation.find(query)
            .select("name description code parentDesignation organizationID isSystemDefault ot_enabled photoRequired punchMode")
            .lean()

        const childrenByParent = {}
        const roots = []
        for (const d of all) {
            if (d.parentDesignation) {
                const key = d.parentDesignation.toString()
                if (!childrenByParent[key]) childrenByParent[key] = []
                childrenByParent[key].push(d)
            } else {
                roots.push(d)
            }
        }
        const tree = roots.map(r => ({ ...r, children: childrenByParent[r._id.toString()] || [] }))

        return res.status(200).json({ success: true, message: "Designation tree retrieved", data: tree, type: "DesignationTree" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}

export const HandleDesignationDescendants = async (req, res) => {
    try {
        const { designationID } = req.params
        const ids = await getDesignationDescendantIds(designationID)
        return res.status(200).json({ success: true, data: ids, type: "DesignationDescendants" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}


