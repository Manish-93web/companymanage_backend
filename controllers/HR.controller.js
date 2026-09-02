import { Department } from "../models/Department.model.js"
import { HumanResources } from "../models/HR.model.js"
import { Organization } from "../models/Organization.model.js"
import { Employee } from "../models/Employee.model.js"
import { guardOrgScope, isOrgInScope } from "../utils/orgScopeGuard.js"
import { fetchDescendantOrganizationIds } from "../utils/hierarchy.js"
import { logAction } from "../utils/logger.js"
import { syncLinkedEmployeeFromHR } from "../utils/hrEmployeeLinkSync.js"

export const HandleAllHR = async (req, res) => {
    try {
        // ── Org scoping ──
        //
        // `?organizationID=` asks about a SPECIFIC org. Needed because a platform Admin
        // carries NO req.ORGID by design (they are cross-tenant), so the old unconditional
        // `{ organizationID: req.ORGID }` matched `organizationID: undefined` and returned
        // an EMPTY list for them — with no explanation. Scope-guarded, so this widens what
        // you can ASK about, never what you may see.
        //
        // `?includeDescendants=true` extends the result down the group tree, which is what
        // a parent-company HR expects when they manage subsidiaries.
        //
        // ⚠️ DESCENDANTS ARE OPT-IN, NOT THE DEFAULT, and that is deliberate. Several
        // pages use this endpoint as their own ORG CONTEXT and read `hrProfiles[0]`
        // (AttendancePage, HRShiftReports, AttendanceReportView). Making descendants the
        // default would let `[0]` become an HR of a CHILD company, silently switching the
        // organization those pages report on — a much worse bug than the one being fixed.
        // Callers that genuinely manage the group opt in.
        const requestedOrg = req.query.organizationID
        const includeDescendants = req.query.includeDescendants === "true"

        let orgFilter
        const baseOrg = requestedOrg || req.ORGID || null
        if (requestedOrg && !(await guardOrgScope(req, res, requestedOrg))) return

        if (baseOrg) {
            if (includeDescendants) {
                const descendants = await fetchDescendantOrganizationIds(baseOrg)
                orgFilter = { organizationID: { $in: [baseOrg, ...descendants] } }
            } else {
                orgFilter = { organizationID: baseOrg }
            }
        } else {
            // Admin with no org named: cross-tenant by design, same rule as
            // HandleAllTemplates. They narrow it with ?organizationID.
            orgFilter = {}
        }

        const HR = await HumanResources.find(orgFilter).populate("department").populate("organizationID")

        // Add organizationName field to each HR record
        const HRWithOrganizationName = HR.map(hr => ({
            ...hr.toObject(),
            organizationName: hr.organizationID?.name || null
        }));
        
        return res.status(200).json({ success: true, message: "All Human Resources Found Successfully", data: HRWithOrganizationName })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

export const HandleHR = async (req, res) => {
    try {
        const { HRID } = req.params
        // Was exact-org (`organizationID: req.ORGID`) while HandleAllHR's list uses the org
        // tree — so a parent-org HR could SEE a child-org HR in the list but got 404 opening
        // them. isOrgInScope is the shared guard (own tree ∪ grant); docs/ORG_SCOPE.md.
        const HR = await HumanResources.findOne({ _id: HRID }).populate("organizationID")

        if (!HR || !(await isOrgInScope(req, HR.organizationID?._id ?? HR.organizationID))) {
            return res.status(404).json({ success: false, message: "HR Record Not Found" })
        }

        // Add organizationName field to HR record
        const hrObj = {
            ...HR.toObject(),
            organizationName: HR.organizationID?.name || null
        };

        return res.status(200).json({ success: true, message: "Human Resources Found Successfully", data: hrObj })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

export const HandleUpdateHR = async (req, res) => {
    try {
        const { HRID, Updatedata, OrganizationData } = req.body

        if (!HRID || !Updatedata) {
            return res.status(400).json({ success: false, message: "Missing HRID or Updatedata" })
        }

        const existingHR = await HumanResources.findById(HRID)
        if (!existingHR) {
            return res.status(404).json({ success: false, message: "HR Record Not Found" })
        }
        if (!(await guardOrgScope(req, res, existingHR.organizationID))) return;

        // linkedEmployeeID is a system-set cross-reference (Admin create-flow / the Phase 2
        // link action) — never settable through this generic self-service update, which passes
        // whatever the client sends straight through to $set. `status` is the Active/Inactive
        // deactivation switch — an HR must never be able to reactivate (or deactivate) their
        // own account through their own self-service profile edit; only the Admin-side
        // HandleUpdateHR in Admin.controller.js may set it.
        const { linkedEmployeeID: _ignoredLinkedEmployeeID, status: _ignoredStatus, ...safeUpdatedata } = Updatedata

        const updatedHR = await HumanResources.findByIdAndUpdate(HRID, safeUpdatedata, { new: true }).populate("organizationID")

        if (!updatedHR) {
            return res.status(404).json({ success: false, message: "HR Record Not Found" })
        }

        // Phase 3 of the HR<->Employee link — keep the linked Employee's identity fields
        // (if any changed here) in sync. No-op when there is no link, or when this update
        // didn't touch firstname/lastname/contactnumber.
        await syncLinkedEmployeeFromHR(updatedHR, safeUpdatedata)

        // Update organization if OrganizationData is provided
        if (OrganizationData && updatedHR.organizationID) {
            const organizationUpdateData = {};
            if (OrganizationData.gstNo !== undefined) {
                organizationUpdateData.gstNo = OrganizationData.gstNo;
            }
            if (OrganizationData.Address !== undefined) {
                organizationUpdateData.Address = OrganizationData.Address;
            }
            
            if (Object.keys(organizationUpdateData).length > 0) {
                await Organization.findByIdAndUpdate(updatedHR.organizationID._id, organizationUpdateData, { new: true });
                // Re-populate to get updated organization data
                await updatedHR.populate("organizationID");
            }
        }

        // Add organizationName field to updated HR record
        const hrObj = {
            ...updatedHR.toObject(),
            organizationName: updatedHR.organizationID?.name || null
        };

        logAction(req, "UPDATE", "HumanResources", HRID, "HumanResources", {}, Updatedata, `HR record updated`)
        return res.status(200).json({ success: true, message: "Human Resources Updated Successfully", data: hrObj })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

export const HandleDeleteHR = async (req, res) => {
    try {
        const { HRID } = req.params

        // Same widening as HandleHR above (own tree ∪ grant, not exact-org).
        const HR = await HumanResources.findOne({ _id: HRID })

        if (!HR || !(await isOrgInScope(req, HR.organizationID))) {
            return res.status(404).json({ success: false, message: "HR Record Not Found" })
        }


        if (HR.department) {

            const department = await Department.findById(HR.department)

            if (department && department.HumanResources.includes(HRID)) {
                const index = department.HumanResources.indexOf(HRID)
                department.HumanResources.splice(index, 1)
            }

            await department.save()
        }

        // MUST be the HR's OWN org, not req.ORGID. Previously these were always the same
        // (the lookup above was exact-org); now that a parent-org HR or a grant holder can
        // delete an HR belonging to another org, using req.ORGID here would splice the
        // caller's org roster instead of the deleted HR's — silently corrupting both.
        const organization = await Organization.findById(HR.organizationID)
        if (organization) {
            const idx = organization.HRs.indexOf(HRID)
            if (idx !== -1) organization.HRs.splice(idx, 1)
            await organization.save()
        }
        logAction(req, "DELETE", "HumanResources", HRID, "HumanResources", HR.toObject(), {}, `HR record deleted`)
        await HR.deleteOne()

        return res.status(200).json({ success: true, message: "Human Resources Deleted Successfully" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

export const HandleFixEmployeeCodes = async (req, res) => {
    try {
        const EMPLOYEE_CODE_PREFIX = "EMP"
        const EMPLOYEE_CODE_PAD_LENGTH = 4

        // Get organization
        const organization = await Organization.findById(req.ORGID)
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" })
        }

        // Get all employees for this organization, sorted by creation date
        const employees = await Employee.find({ 
            organizationID: req.ORGID,
            empCode: { $exists: true, $ne: null }
        })
            .sort({ createdAt: 1 }) // Sort by creation date to maintain order
            .select('_id firstname lastname email empCode createdAt')
            .lean()

        if (employees.length === 0) {
            return res.status(200).json({ 
                success: true, 
                message: "No employees found to fix",
                data: { fixed: 0, total: 0 }
            })
        }

        // Track used codes for this organization
        const usedCodes = new Set()
        let currentIndex = 1
        let fixedCount = 0
        const updates = []

        for (const emp of employees) {
            try {
                // Generate new code
                let newCode
                let attempts = 0
                const maxAttempts = 1000

                while (attempts < maxAttempts) {
                    newCode = `${EMPLOYEE_CODE_PREFIX}${String(currentIndex).padStart(EMPLOYEE_CODE_PAD_LENGTH, "0")}`
                    
                    // Check if code is already used in this batch or exists in DB
                    if (!usedCodes.has(newCode)) {
                        const existing = await Employee.findOne({
                            organizationID: req.ORGID,
                            empCode: newCode,
                            _id: { $ne: emp._id } // Exclude current employee
                        }).select('_id').lean()

                        if (!existing) {
                            break // Code is available
                        }
                    }
                    
                    currentIndex++
                    attempts++
                }

                if (attempts >= maxAttempts) {
                    console.error(`Could not generate unique code for employee ${emp.email}`)
                    continue
                }

                // Only update if code has changed
                if (emp.empCode !== newCode) {
                    updates.push({
                        updateOne: {
                            filter: { _id: emp._id },
                            update: { $set: { empCode: newCode } }
                        }
                    })
                    fixedCount++
                }

                usedCodes.add(newCode)
                currentIndex++

            } catch (error) {
                console.error(`Error updating employee ${emp.email}:`, error.message)
            }
        }

        // Bulk update all changes
        if (updates.length > 0) {
            await Employee.bulkWrite(updates)
        }

        return res.status(200).json({ 
            success: true, 
            message: `Employee codes fixed successfully for ${organization.name}`,
            data: { 
                fixed: fixedCount, 
                total: employees.length,
                organization: organization.name
            }
        })

    } catch (error) {
        console.error("Error fixing employee codes:", error)
        return res.status(500).json({ 
            success: false, 
            message: "Internal Server Error", 
            error: error.message 
        })
    }
}