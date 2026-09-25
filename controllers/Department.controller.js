import { Department } from "../models/Department.model.js"
import { Employee } from "../models/Employee.model.js"
import { Organization } from "../models/Organization.model.js"
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds } from "../utils/hierarchy.js"
import { validateParentEntity, getDepartmentDescendantIds } from "../utils/hierarchyHelpers.js"
import { createOrgEntity } from "../utils/orgEntityFactory.js"
import { validateOrgMove } from "../utils/orgEntityMove.js"
import { logAction } from "../utils/logger.js"
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js"
import { PUNCH_MODE_INHERIT, PUNCH_MODE_INHERIT_VALUES } from "../config/enums.js"

// Returns the set of org IDs the current user is allowed to act on.
// Admin → null (no scope filter — full access).
// HR/Mgr → own ORGID + all descendant orgs. Used by Dept/Desig CRUD to let a
// parent-org HR manage a child org's masters without dropping security.
const getAccessibleOrgIDSet = async (req) => {
    if (req.Role === "Admin") return null
    if (!req.ORGID && !(req.scopeOrganizationIDs?.length)) return new Set()
    // Own org + descendants UNIONED with any explicit multi-org grant
    // (PermissionAssignment.scopeOrganizationIDs) + those orgs' descendants — an HR granted
    // sibling companies must be able to manage their masters too.
    return await resolveScopedOrgIds(req)
}

export const HandleCreateDepartment = async (req, res) => {
    try {
        const { name, description, isSystemDefault, attendanceMode, ot_enabled, photoRequired, punchMode, code, parentDepartment, leavePlanID, organizationID, sanctionedHeadcount } = req.body

        if (!name) {
            return res.status(400).json({ success: false, message: "Department Name is required (HR)" })
        }
        if (!description) {
            return res.status(400).json({ success: false, message: "Description is required (HR)" })
        }

        // "" / null / undefined all mean "not set" (matches employee-form conventions
        // elsewhere in this codebase). Anything else must be a non-negative number.
        let sanctionedHeadcountValue = null
        if (sanctionedHeadcount !== null && sanctionedHeadcount !== undefined && sanctionedHeadcount !== "") {
            const n = Number(sanctionedHeadcount)
            if (!Number.isFinite(n) || n < 0) {
                return res.status(400).json({ success: false, message: "Sanctioned Headcount must be a non-negative number" })
            }
            sanctionedHeadcountValue = n
        }

        // Only Admin can create system defaults
        const isSystem = (isSystemDefault === true || isSystemDefault === "true") && req.Role === "Admin";

        // Org resolution + scope check:
        //   - System default → org is null (Admin only)
        //   - Body org provided → must be within HR's hierarchy (own + descendants)
        //   - No body org → fall back to HR's own org (back-compat)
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

        const result = await createOrgEntity(Department,
            {
                name, description, code, organizationID: targetOrgID, isSystemDefault: isSystem, parent: parentDepartment,
                extraFields: {
                    attendanceMode: attendanceMode || "Office",
                    ot_enabled: typeof ot_enabled === 'boolean' ? ot_enabled : false,
                    leavePlanID: leavePlanID || null,
                    photoRequired: photoRequired || "Inherit",
                    punchMode: punchMode || PUNCH_MODE_INHERIT,
                    sanctionedHeadcount: sanctionedHeadcountValue,
                },
            },
            { parentField: "parentDepartment", label: "Department" })
        if (!result.ok) return res.status(400).json({ success: false, message: result.message })

        logAction(req, "CREATE", "Department", result.entity._id, "Department", {}, result.entity.toObject(), `Department "${name}" created`)
        return res.status(200).json({ success: true, message: "Department created successfully", data: result.entity, type: "CreateDepartment" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}

export const HandleAllDepartments = async (req, res) => {
    try {
        const manualOrgId = req.query.orgId || req.query.organizationID;
        let query = {};

        if (req.query.type === 'system') {
            query = { isSystemDefault: true };
        } else if (manualOrgId && req.Role === "Admin") {
            // Admin filtering to one org. Rolls the filter DOWN to descendant orgs and —
            // on request — UP to ancestors, because a shared master often lives on the
            // group parent (project_group_org_shared_masters); an exact match would show
            // the org's own list as empty. Mirrors the retired
            // HandleGetAllDepartmentsForAdmin, which the Admin Departments page used to
            // call with exactly these two params.
            const descendantIds = await fetchDescendantOrganizationIds(manualOrgId);
            const ancestorIds = req.query.includeAncestors === 'true'
                ? await fetchAncestorOrganizationIds(manualOrgId)
                : [];
            query.organizationID = { $in: [manualOrgId, ...descendantIds, ...ancestorIds] };
        } else if (req.Role === "Admin") {
            // Admin sees all by default if not asking for specific org or system defaults
            query = {};
        } else {
            // Standard User (HR/Employee) or Admin (with target logic)
            // 1. Get current Org ID or target Org ID from query
            const targetOrgID = manualOrgId || req.ORGID;

            if (!targetOrgID) {
                return res.status(400).json({ success: false, message: "Organization ID is required" });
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

                // 4. Query: Include ancestors + descendants (upwards and downwards visibility) + system defaults
                query = {
                    $or: [
                        { organizationID: { $in: [...new Set([...ancestorOrgIDs, ...descendantIDs].map(id => id.toString()))] } },
                        { isSystemDefault: true }
                    ]
                };
            }
        }

        // NOTE: this used to also populate `employees` (with 3 further nested populates
        // per employee) — a full, unpaginated employee dump riding along on every "list
        // departments" call, at O(org headcount) cost nothing here actually reads. Grepped
        // every frontend consumer (DepartmentPage, OrgChartView, AttendanceReportsPage,
        // GrievanceReportsPage) — none reads `department.employees`. Dropped.
        const departments = await Department.find(query).populate([
            { path: "notice", select: "title audience createdby" },
            { path: "HumanResources", select: "firstname lastname email contactnumber" },
            { path: "organizationID", select: "name organizationType parentOrganization" },
            { path: "leavePlanID", select: "name isDefault isActive" }
        ]).select("name description organizationID ot_enabled parentDepartment code attendanceMode photoRequired punchMode isSystemDefault leavePlanID sanctionedHeadcount")

        return res.status(200).json({ success: true, message: "All departments retrieved successfully", data: departments, type: "AllDepartments" })
    } catch (error) {
        // console.error("Error in HandleAllDepartments:", error);
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}

export const HandleDepartment = async (req, res) => {
    try {
        const { departmentID } = req.params
        const allowedOrgs = await getAccessibleOrgIDSet(req)
        const query = allowedOrgs
            ? { _id: departmentID, organizationID: { $in: [...allowedOrgs] } }
            : { _id: departmentID }
        const department = await Department.findOne(query)

        if (!department) {
            return res.status(404).json({ success: false, message: "Department not found" })
        }

        return res.status(200).json({
            success: true, message: department.name, data: department, type: "GetDepartment"
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}

export const HandleUpdateDepartment = async (req, res) => {
    try {
        const { departmentID, UpdatedDepartment, employeeIDArray } = req.body

        // Scope: Admin → any dept; HR → any dept whose org is within own hierarchy
        const allowedOrgs = await getAccessibleOrgIDSet(req)
        const query = allowedOrgs
            ? { _id: departmentID, organizationID: { $in: [...allowedOrgs] } }
            : { _id: departmentID }
        const SelectedDepartment = await Department.findOne(query)

        if (!SelectedDepartment) {
            return res.status(404).json({ success: false, message: "Department not found" })
        }

        if (employeeIDArray) {

            const employees = SelectedDepartment.employees

            const SelectedEmployees = []
            const RejectedEmployees = []

            for (let index = 0; index < employeeIDArray.length; index++) {
                if (!employees.includes(employeeIDArray[index])) {
                    SelectedEmployees.push(employeeIDArray[index]);
                }
                else {
                    RejectedEmployees.push(employeeIDArray[index]);
                }
            }

            if (RejectedEmployees.length > 0) {
                return res.status(400).json({ success: false, message: `Some Employees Are Already Belongs To ${SelectedDepartment.name} Department`, EmployeeList: RejectedEmployees })
            }

            for (let index = 0; index < SelectedEmployees.length; index++) {
                employees.push(SelectedEmployees[index])
            }

            await Employee.updateMany({ _id: { $in: SelectedEmployees } }, { $set: { department: departmentID } }) // interesting
            await SelectedDepartment.save()

            logAction(req, "UPDATE", "Department", departmentID, "Department", {}, { addedEmployees: SelectedEmployees }, `Added ${SelectedEmployees.length} employee(s) to department "${SelectedDepartment.name}"`)
            return res.status(200).json({ success: true, message: `Employees Added Successfully to ${SelectedDepartment.name} Department`, data: SelectedDepartment, type: "DepartmentEMUpdate" })
        }

        if (UpdatedDepartment && typeof UpdatedDepartment.ot_enabled !== 'undefined') {
            UpdatedDepartment.ot_enabled = !!UpdatedDepartment.ot_enabled;
        }

        // findByIdAndUpdate skips schema validators, so an out-of-enum punchMode would be
        // written straight to the document and then silently break the cascade. Validate here.
        if (UpdatedDepartment && typeof UpdatedDepartment.punchMode !== 'undefined'
            && !PUNCH_MODE_INHERIT_VALUES.includes(UpdatedDepartment.punchMode)) {
            return res.status(400).json({ success: false, message: `Invalid punchMode. Allowed: ${PUNCH_MODE_INHERIT_VALUES.join(', ')}` })
        }

        // Same reason as punchMode above — findByIdAndUpdate bypasses the schema's `min`
        // validator, and this field feeds a subtraction (Vacancy Count) that must never
        // silently go negative-from-input. "" / null both mean "clear it".
        if (UpdatedDepartment && Object.prototype.hasOwnProperty.call(UpdatedDepartment, 'sanctionedHeadcount')) {
            const raw = UpdatedDepartment.sanctionedHeadcount
            if (raw === null || raw === undefined || raw === "") {
                UpdatedDepartment.sanctionedHeadcount = null
            } else {
                const n = Number(raw)
                if (!Number.isFinite(n) || n < 0) {
                    return res.status(400).json({ success: false, message: "Sanctioned Headcount must be a non-negative number" })
                }
                UpdatedDepartment.sanctionedHeadcount = n
            }
        }

        // Hierarchy validation: parentDepartment can only change if no children depend on this dept being a root
        if (UpdatedDepartment && Object.prototype.hasOwnProperty.call(UpdatedDepartment, 'parentDepartment')) {
            const newParent = UpdatedDepartment.parentDepartment || null
            if (newParent) {
                const childCount = await Department.countDocuments({ parentDepartment: departmentID })
                if (childCount > 0) {
                    return res.status(400).json({ success: false, message: `Cannot make this department a sub-department — ${childCount} sub-department(s) already depend on it` })
                }
                const check = await validateParentEntity(Department, newParent, SelectedDepartment.organizationID, departmentID, "parentDepartment", "Department")
                if (!check.valid) return res.status(400).json({ success: false, message: check.message })
            }
        }

        // Org move (e.g. lifting a department onto the group parent so every entity under
        // it shares one master). Guarded by validateOrgMove: employees keep their ObjectId
        // link, so the only real risk is the department dropping out of an org's visibility
        // scope — which that check refuses. isSystemDefault stays immutable.
        let moveResult = { moved: false }
        if (UpdatedDepartment) {
            if (Object.prototype.hasOwnProperty.call(UpdatedDepartment, "organizationID")) {
                moveResult = await validateOrgMove(Department, SelectedDepartment, UpdatedDepartment.organizationID, {
                    parentField: "parentDepartment",
                    employeeField: "department",
                    label: "Department",
                    allowedOrgs,
                })
                if (!moveResult.ok) return res.status(400).json({ success: false, message: moveResult.message })
                if (!moveResult.moved) delete UpdatedDepartment.organizationID
                else UpdatedDepartment.organizationID = moveResult.newOrgID
            }
            delete UpdatedDepartment.isSystemDefault
        }

        const department = await Department.findByIdAndUpdate(departmentID, UpdatedDepartment, { new: true })

        // Sub-departments must live in the same org as their parent — carry them along.
        if (moveResult.moved && moveResult.childIDs?.length) {
            await Department.updateMany({ _id: { $in: moveResult.childIDs } }, { $set: { organizationID: moveResult.newOrgID } })
        }
        logAction(req, "UPDATE", "Department", departmentID, "Department", SelectedDepartment.toObject(), UpdatedDepartment, `Department "${SelectedDepartment.name}" updated`)
        return res.status(200).json({ success: true, message: "Department updated successfully", data: department, type: "DepartmentDEUpdate" })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}


export const HandleDeleteDepartment = async (req, res) => {
    try {
        const { departmentID, employeeIDArray, action } = req.body

        if (action === "delete-department") {

            const allowedOrgs = await getAccessibleOrgIDSet(req)
            const query = allowedOrgs
                ? { _id: departmentID, organizationID: { $in: [...allowedOrgs] } }
                : { _id: departmentID }
            const department = await Department.findOne(query)

            if (!department) {
                return res.status(404).json({ success: false, message: "Department not found" })
            }

            const childCount = await Department.countDocuments({ parentDepartment: departmentID })
            if (childCount > 0) {
                return res.status(400).json({ success: false, message: `Cannot delete — ${childCount} sub-department(s) exist. Remove sub-departments first.` })
            }

            await Employee.updateMany({ _id: { $in: department.employees } }, { $set: { department: null } })

            await Department.findByIdAndDelete(departmentID)
            logAction(req, "DELETE", "Department", departmentID, "Department", department.toObject(), {}, `Department "${department.name}" deleted`)
            return res.status(200).json({ success: true, message: "Department deleted successfully", type: "DepartmentDelete" })
        }

        if (action === "delete-employee") {

            const allowedOrgs = await getAccessibleOrgIDSet(req)
            const deptQuery = allowedOrgs
                ? { _id: departmentID, organizationID: { $in: [...allowedOrgs] } }
                : { _id: departmentID }
            const department = await Department.findOne(deptQuery)

            if (!department) {
                return res.status(404).json({ success: false, message: "Department not found" })
            }

            for (let index = 0; index < employeeIDArray.length; index++) {
                department.employees.splice(department.employees.indexOf(employeeIDArray[index]), 1)
            }

            await department.save()

            await Employee.updateMany({ _id: { $in: employeeIDArray } }, { $set: { department: null } })
            logAction(req, "UPDATE", "Department", departmentID, "Department", {}, { removedEmployees: employeeIDArray }, `Removed ${employeeIDArray.length} employee(s) from department "${department.name}"`)
            return res.status(200).json({ success: true, message: "Employee deleted successfully", type: "RemoveEmployeeDE" })
        }


    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}

// Returns flat list grouped into parent + children for tree UIs.
// Format: [{ ...parentDept, children: [...subDepts] }]
export const HandleDepartmentTree = async (req, res) => {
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
            // Scope guard: non-Admin can only query orgs within their own hierarchy.
            // Without this, any HR could pass ?organizationID=<any-other-org> and read its tree.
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
            query = {
                $or: [
                    { organizationID: { $in: [...new Set([...ancestorOrgIDs, ...descendantIDs].map(id => id.toString()))] } },
                    { isSystemDefault: true }
                ]
            }
        }

        const all = await Department.find(query)
            .select("name description code parentDepartment organizationID isSystemDefault ot_enabled attendanceMode photoRequired punchMode")
            .lean()

        const childrenByParent = {}
        const roots = []
        for (const d of all) {
            if (d.parentDepartment) {
                const key = d.parentDepartment.toString()
                if (!childrenByParent[key]) childrenByParent[key] = []
                childrenByParent[key].push(d)
            } else {
                roots.push(d)
            }
        }
        const tree = roots.map(r => ({ ...r, children: childrenByParent[r._id.toString()] || [] }))

        return res.status(200).json({ success: true, message: "Department tree retrieved", data: tree, type: "DepartmentTree" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}

// Returns [self + child IDs] — used by reports/filters to roll up parent-level filter into children.
export const HandleDepartmentDescendants = async (req, res) => {
    try {
        const { departmentID } = req.params
        const ids = await getDepartmentDescendantIds(departmentID)
        return res.status(200).json({ success: true, data: ids, type: "DepartmentDescendants" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}