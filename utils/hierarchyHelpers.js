import mongoose from "mongoose"
import { Department } from "../models/Department.model.js"
import { Designation } from "../models/Designation.model.js"

// Returns "Parent / Child" for sub-dept, "Parent" for root, "" if missing.
export const buildDepartmentPath = async (deptId) => {
    if (!deptId) return ""
    const dept = await Department.findById(deptId).select("name parentDepartment").lean()
    if (!dept) return ""
    if (!dept.parentDepartment) return dept.name
    const parent = await Department.findById(dept.parentDepartment).select("name").lean()
    return parent ? `${parent.name} / ${dept.name}` : dept.name
}

export const buildDesignationPath = async (desigId) => {
    if (!desigId) return ""
    const desig = await Designation.findById(desigId).select("name parentDesignation").lean()
    if (!desig) return ""
    if (!desig.parentDesignation) return desig.name
    const parent = await Designation.findById(desig.parentDesignation).select("name").lean()
    return parent ? `${parent.name} / ${desig.name}` : desig.name
}

// If `deptId` is a parent, returns [parentId, ...childIds]. If leaf or unknown, returns [deptId].
// Use in $match queries to roll up parent-level filters into all sub-departments.
export const getDepartmentDescendantIds = async (deptId) => {
    if (!deptId) return []
    const id = typeof deptId === "string" ? new mongoose.Types.ObjectId(deptId) : deptId
    const result = await Department.aggregate([
        { $match: { _id: id } },
        {
            $graphLookup: {
                from: "departments",
                startWith: "$_id",
                connectFromField: "_id",
                connectToField: "parentDepartment",
                as: "descendants",
                maxDepth: 1
            }
        },
        { $project: { descendants: { _id: 1 } } }
    ])
    if (!result.length) return [id.toString()]
    const ids = [id.toString(), ...result[0].descendants.map(d => d._id.toString())]
    return [...new Set(ids)]
}

export const getDesignationDescendantIds = async (desigId) => {
    if (!desigId) return []
    const id = typeof desigId === "string" ? new mongoose.Types.ObjectId(desigId) : desigId
    const result = await Designation.aggregate([
        { $match: { _id: id } },
        {
            $graphLookup: {
                from: "designations",
                startWith: "$_id",
                connectFromField: "_id",
                connectToField: "parentDesignation",
                as: "descendants",
                maxDepth: 1
            }
        },
        { $project: { descendants: { _id: 1 } } }
    ])
    if (!result.length) return [id.toString()]
    const ids = [id.toString(), ...result[0].descendants.map(d => d._id.toString())]
    return [...new Set(ids)]
}

// Validates that `parentId` can be assigned as parent of `childId` (or new entity in `orgId`).
// Rules: same orgID OR parent is system default; parent must be a root (no grandparents); not self.
// `session`: pass when the parent may have been created earlier in the SAME uncommitted
// transaction (all-or-none bulk imports) — without it, an in-transaction parent is invisible
// to this read and would wrongly report "Parent not found".
// Returns { valid: true } or { valid: false, message }.
export const validateParentEntity = async (Model, parentId, orgId, childId, parentField, label, session = null) => {
    if (!parentId) return { valid: true }
    if (childId && parentId.toString() === childId.toString()) {
        return { valid: false, message: `${label} cannot be its own parent` }
    }
    const parent = await Model.findById(parentId).select(`name organizationID isSystemDefault ${parentField}`).session(session).lean()
    if (!parent) return { valid: false, message: `Parent ${label.toLowerCase()} not found` }
    if (parent[parentField]) {
        return { valid: false, message: `Only 2-level hierarchy allowed — chosen parent is itself a sub-${label.toLowerCase()}` }
    }
    const sameOrg = orgId && parent.organizationID && parent.organizationID.toString() === orgId.toString()
    if (!parent.isSystemDefault && !sameOrg) {
        return { valid: false, message: `Parent ${label.toLowerCase()} must belong to the same organization` }
    }
    return { valid: true }
}
