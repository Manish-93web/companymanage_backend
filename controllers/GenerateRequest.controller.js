import bcrypt from "bcrypt"
import { Department } from "../models/Department.model.js"
import { Employee } from "../models/Employee.model.js"
import { HumanResources } from "../models/HR.model.js"
import { GenerateRequest, DEVICE_REQUEST_TITLES } from "../models/GenerateRequest.model.js"
import { fetchDescendantOrganizationIds } from "../utils/hierarchy.js"
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js"
import { logAction } from "../utils/logger.js"
import { resolveManagedEmployeeIDs } from "../utils/managerTeamScope.js"
import { isOwnEmployeeProfile } from "../utils/deviceBinding.js"

const isDeviceRequest = (requesttitle) => DEVICE_REQUEST_TITLES.includes(requesttitle)

const OWN_DEVICE_APPROVAL_MESSAGE = "You can't approve the device request for your own account. Ask an Admin or another HR to approve it."

// Parse a Device Change Request's `requestconent` into a device object.
// Example input: "DeviceId: 123, Model: iPhone, Name: John's iPhone, OS: iOS 17, FcmToken: abc..., FcmPlatform: ios, AppVersion: 1.0.5"
// Keys are case-insensitive. Used by both single and bulk approval handlers.
const parseDeviceContent = (content) => {
    const info = {}
    if (!content || typeof content !== 'string') return info
    content.split(",").forEach(pair => {
        const colonIdx = pair.indexOf(":")
        if (colonIdx === -1) return
        const k = pair.slice(0, colonIdx).trim().toLowerCase()
        const v = pair.slice(colonIdx + 1).trim()
        if (!v) return
        if (k === "deviceid") info.deviceId = v
        else if (k === "model") info.model = v
        else if (k === "name") info.name = v
        else if (k === "os") info.osVersion = v
        else if (k === "fcmtoken") info.fcmToken = v
        else if (k === "fcmplatform") info.fcmPlatform = v
        else if (k === "appversion") info.appVersion = v
    })
    return info
}

// Only one device can be active per employee (Employee.device is a single object, not an
// array). Approving one device request for an employee makes every other still-Pending
// device request for that same employee stale — auto-reject them so the Device Requests
// list never shows more than one Pending row per employee at a time.
const autoRejectOtherPendingDeviceRequests = async (employeeId, excludeRequestId, approverInfo) => {
    await GenerateRequest.updateMany(
        {
            employee: employeeId,
            _id: { $ne: excludeRequestId },
            requesttitle: { $in: DEVICE_REQUEST_TITLES },
            status: "Pending"
        },
        {
            $set: {
                status: "Rejected",
                remark: "Auto-rejected — superseded by approval of another device request for this employee.",
                approvedby: approverInfo.approvedby,
                approvedByType: approverInfo.approvedByType,
                approvalDate: new Date()
            }
        }
    )
}

export const HandleCreateGenerateRequest = async (req, res) => {
    try {
        const { requesttitle, requestconent, employeeID } = req.body
        const targetEmployeeId = employeeID || req.EMid

        if (!requesttitle || !requestconent || !targetEmployeeId) {
            return res.status(400).json({ success: false, message: "All fields are required" })
        }

        const employee = await Employee.findOne({ _id: targetEmployeeId, organizationID: req.ORGID })

        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" })
        }

        // A deputed employee's home-side department is legitimately null (their real desk
        // is the deputation's hostDepartmentID) — only validate it when one is actually set,
        // rather than 404ing an employee out of raising any request while deputed.
        let departmentId = null
        if (employee.department) {
            const department = await Department.findOne({ _id: employee.department, organizationID: req.ORGID })
            if (!department) {
                return res.status(404).json({ success: false, message: "Department not found" })
            }
            departmentId = department._id
        }

        const generaterequest = await GenerateRequest.findOne({
            requesttitle: requesttitle,
            requestconent: requestconent,
            employee: targetEmployeeId,
            department: departmentId
        })

        if (generaterequest) {
            return res.status(409).json({ success: false, message: "Request already exists" })
        }

        const newGenerateRequest = await GenerateRequest.create({
            requesttitle: requesttitle,
            requestconent: requestconent,
            employee: targetEmployeeId,
            department: departmentId,
            organizationID: req.ORGID,
            category: isDeviceRequest(requesttitle) ? "Device" : "General"
        })

        employee.generaterequest.push(newGenerateRequest._id)
        await employee.save()

        logAction(req, "CREATE", "Request", newGenerateRequest._id, "GenerateRequest", {}, newGenerateRequest.toObject(),
            `Request "${requesttitle}" created for employee ${targetEmployeeId}`)

        return res.status(200).json({ success: true, message: "Request Generated Successfully", data: newGenerateRequest })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

export const HandleAllGenerateRequest = async (req, res) => {
    try {
        const { organizationID, hrID, category, status } = req.query;
        let query = {};
        let allowedOrgIDs = [];

        // Backend-enforced module split — "Device" only returns device registry requests
        // (matching legacy docs by title too, since `category` didn't exist before), "General"
        // excludes them entirely so device rows never leak into the Requests page.
        if (category === "Device") {
            query.$or = [{ category: "Device" }, { requesttitle: { $in: DEVICE_REQUEST_TITLES } }]
        } else if (category === "General") {
            query.category = { $ne: "Device" }
            query.requesttitle = { $nin: DEVICE_REQUEST_TITLES }
        }

        if (organizationID && organizationID !== "all") {
            const descendants = await fetchDescendantOrganizationIds(organizationID);
            allowedOrgIDs = [organizationID, ...descendants];
        } else if (req.ORGID) {
            allowedOrgIDs = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md
        }

        // `hrID` narrows to that HR's own org EXACTLY (no descendant expansion), overwriting
        // any organizationID resolution above — mirrors HandleGetAllRequestsForAdmin's own
        // hrID param and its own organizationID-then-hrID precedence, added so the Admin-only
        // duplicate can retire onto this endpoint.
        if (hrID && hrID !== "all") {
            const hr = await HumanResources.findById(hrID).select("organizationID");
            if (hr?.organizationID) allowedOrgIDs = [hr.organizationID];
        }

        if (req.Role !== "Admin") {
            // For non-admins, if allowedOrgIDs is empty (shouldn't happen with valid tokens), we still want to restrict to req.ORGID if possible
            const finalOrgIDs = allowedOrgIDs.length > 0 ? allowedOrgIDs : (req.ORGID ? [req.ORGID] : []);
            if (finalOrgIDs.length > 0) {
                query.organizationID = { $in: finalOrgIDs };
            }
        } else if (allowedOrgIDs.length > 0) {
            // For admins, only restrict if organizationID filter was applied
            query.organizationID = { $in: allowedOrgIDs };
        }
        
        // Filter by Active Employees Only
        let primarySubIds = null;
        if (req.Role === "Manager") {
            // Subordinate match authorises visibility regardless of org. Matrix included
            // for visibility; approval endpoint restricts to primary.
            const managerId = req.EMid || req.userId;
            const subs = await Employee.find({
                $or: [{ reportingManagerIDs: managerId }, { matrixManagerIDs: managerId }],
                status: "Active"
            }).select("_id reportingManagerIDs");
            const mgrStr = managerId?.toString();
            primarySubIds = new Set(subs
                .filter(s => (s.reportingManagerIDs || []).some(id => id.toString() === mgrStr))
                .map(s => s._id.toString()));
            query.employee = { $in: subs.map(s => s._id) };
        } else {
            let empQuery = { status: "Active" };
            if (query.organizationID) {
                empQuery.organizationID = query.organizationID;
            } else if (req.Role !== "Admin" && req.ORGID) {
                empQuery.organizationID = req.ORGID;
            }
            const activeEmployees = await Employee.find(empQuery).select("_id");
            query.employee = { $in: activeEmployees.map(e => e._id) };
        }

        // Mirrors HandleGetAllRequestsForAdmin's own `status` param.
        if (status && status !== "all") query.status = status;

        const requestes = await GenerateRequest.find(query)
            .populate("employee", "firstname lastname email empCode contactnumber organizationID")
            .populate("department", "name")
            .populate("organizationID", "name")
            .populate("approvedby", "firstname lastname")
            .lean()

        // Hierarchical Sort: Pending first, then Approved, then Rejected. Then by createdAt desc.
        const statusOrder = { "Pending": 1, "Approved": 2, "Rejected": 3 };
        const sortedRequests = requestes.sort((a, b) => {
            const orderA = statusOrder[a.status] || 99;
            const orderB = statusOrder[b.status] || 99;
            if (orderA !== orderB) return orderA - orderB;
            return new Date(b.createdAt) - new Date(a.createdAt);
        });

        const data = primarySubIds
            ? sortedRequests.map(r => ({ ...r, isMatrixOnly: !primarySubIds.has(r.employee?._id?.toString()) }))
            : sortedRequests;

        return res.status(200).json({ success: true, message: "All requestes retrieved successfully", data })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

export const HandleGenerateRequest = async (req, res) => {
    try {
        const { requestID } = req.params
        const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md
        const query = req.Role === "Admin" ? { _id: requestID } : { _id: requestID, organizationID: { $in: allowedOrgIDs } }
        const request = await GenerateRequest.findOne(query)
            .populate("employee", "firstname lastname email empCode contactnumber")
            .populate("department", "name")
            .populate("organizationID", "name")
            .populate("approvedby", "firstname lastname")
        if (!request) {
            return res.status(404).json({ success: false, message: "Request not found" })
        }
        return res.status(200).json({ success: true, message: "Request retrieved successfully", data: request })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

export const HandleUpdateRequestByEmployee = async (req, res) => {
    try {
        const { requestID, requesttitle, requestconent } = req.body
        // An Employee caller may only edit their OWN request. An HR caller (RequestsPage.jsx's
        // shared dialog) is scoped to their own org tree the same way HandleUpdateRequestByHR's
        // else-branch already does — this route previously had NO check at all for HR/Admin
        // (any HR account could edit any org's request by guessing/enumerating requestID).
        let query;
        if (req.EMid) {
            query = { _id: requestID, employee: req.EMid };
        } else if (req.AdminId) {
            query = { _id: requestID };
        } else {
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md
            query = { _id: requestID, organizationID: { $in: allowedOrgIDs } };
        }
        const request = await GenerateRequest.findOneAndUpdate(query, { requesttitle, requestconent }, { new: true })

        if (!request) {
            return res.status(404).json({ success: false, message: "Request not found" })
        }

        return res.status(200).json({ success: true, message: "Request updated successfully", data: request })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

export const HandleUpdateRequestByHR = async (req, res) => {
    try {
        const { requestID, approvedby, status, remark, UpdatedData } = req.body

        // Support both data structures: direct or nested in UpdatedData
        const finalStatus = status || UpdatedData?.status
        const finalRemark = remark || UpdatedData?.remark || ""
        const finalApprovedby = approvedby || UpdatedData?.approvedby || req.HRid || req.AdminId || req.EMid || req.userId
        const finalRequestContent = UpdatedData?.requestconent || req.body.requestconent

        if (!requestID) {
            return res.status(400).json({ success: false, message: "Request ID is required" })
        }

        if (finalStatus === "Rejected" && !finalRemark.trim()) {
            return res.status(400).json({ success: false, message: "Remark is required when rejecting a request" })
        }

        let query;
        if (req.Role === "Admin") {
            query = { _id: requestID };
        } else if (req.Role === "Manager") {
            // Manager approves only primary subordinates; matrix is read-only. Cross-org OK.
            const managerId = req.EMid || req.userId;
            const primarySubs = await Employee.find({ reportingManagerIDs: managerId }).select("_id");
            const primarySubIds = primarySubs.map(s => s._id);
            if (primarySubIds.length === 0) {
                return res.status(403).json({ success: false, message: "You have no primary subordinates to approve requests for." });
            }
            query = { _id: requestID, employee: { $in: primarySubIds } };
        } else {
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md
            query = { _id: requestID, organizationID: { $in: allowedOrgIDs } };
        }

        const updateData = {
            approvedby: finalApprovedby,
            approvalDate: new Date()
        }

        if (finalStatus) updateData.status = finalStatus
        if (finalRequestContent) updateData.requestconent = finalRequestContent

        if (req.Role === "Admin") {
            updateData.approvedByType = "Admin"
        } else if (req.Role === "Manager") {
            updateData.approvedByType = "Employee"
        } else {
            updateData.approvedByType = "HumanResources"
        }

        // Set remark only if provided, or clear it if status is not Rejected
        if (finalStatus === "Rejected") {
            updateData.remark = finalRemark.trim()
        } else {
            updateData.remark = "" // Clear remark for Approved/Pending
        }

        // An HR's own mobile device is approved through this queue too (see UnifiedAuth's HR
        // branch) — they must not be able to approve it themselves.
        if (finalStatus === "Approved" && req.Role !== "Admin" && req.Role !== "Manager" && req.HRid) {
            const target = await GenerateRequest.findOne(query).select("employee requesttitle").lean()
            if (target && isDeviceRequest(target.requesttitle) &&
                await isOwnEmployeeProfile({ hrId: req.HRid, employeeId: target.employee })) {
                return res.status(403).json({ success: false, message: OWN_DEVICE_APPROVAL_MESSAGE })
            }
        }

        const request = await GenerateRequest.findOneAndUpdate(query, updateData, { new: true })

        if (!request) {
            return res.status(404).json({ success: false, message: "Request not found" })
        }

        // If this is a device request and status is Approved, update employee device info
        if (isDeviceRequest(request.requesttitle) && request.status === "Approved") {
            const deviceInfo = parseDeviceContent(request.requestconent);
            if (deviceInfo.deviceId) {
                deviceInfo.approvedAt = new Date();
                deviceInfo.approvedBy = updateData.approvedby;
                deviceInfo.approvedByType = updateData.approvedByType;
                if (deviceInfo.fcmToken) deviceInfo.fcmLastSeenAt = new Date();
                await Employee.findByIdAndUpdate(request.employee, { device: deviceInfo });
                await autoRejectOtherPendingDeviceRequests(request.employee, request._id, {
                    approvedby: updateData.approvedby,
                    approvedByType: updateData.approvedByType
                });
            }
        }

        logAction(req, finalStatus === "Approved" ? "APPROVE" : finalStatus === "Rejected" ? "REJECT" : "UPDATE",
            "Request", requestID, "GenerateRequest",
            { status: "Pending" }, { status: finalStatus, remark: finalStatus === "Rejected" ? finalRemark : "" },
            `Request ${finalStatus} by ${req.Role}`)

        return res.status(200).json({ success: true, message: "Request updated successfully", data: request })
    } catch (error) {
        return res.status(500).json({ error: error, success: false, message: "Internal Server Error" })
    }
}

export const HandleBulkUpdateDeviceRequests = async (req, res) => {
    try {
        const { requestIDs, status, remark } = req.body

        if (!requestIDs || !Array.isArray(requestIDs) || !status) {
            return res.status(400).json({ success: false, message: "Request IDs and status are required" })
        }

        if (status === "Rejected" && !remark?.trim()) {
            return res.status(400).json({ success: false, message: "Remark is required when rejecting requests" })
        }

        // Same scope predicate as HandleUpdateRequestByHR's single-record sibling — this
        // handler used `findByIdAndUpdate(requestID, ...)` with no scope filter at all,
        // letting any HR/Manager bulk-approve/reject requests (and, for device requests,
        // overwrite the target employee's registered device) belonging to any org.
        let managerPrimarySubIds = null
        let allowedOrgIDs = null
        if (req.Role === "Manager") {
            const managerId = req.EMid || req.userId;
            const primarySubs = await Employee.find({ reportingManagerIDs: managerId }).select("_id");
            managerPrimarySubIds = primarySubs.map(s => s._id);
        } else if (req.Role !== "Admin") {
            allowedOrgIDs = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md
        }

        // Only one device can be active per employee. If this batch approves more than one
        // device request for the same employee, whichever is processed last would silently
        // overwrite the others on Employee.device while every row still shows "Approved" —
        // block the whole batch instead so HR resolves them one at a time. Scoped the same
        // way as the write loop below so this never reads/reacts to rows outside the caller's
        // authority.
        if (status === "Approved") {
            const preScopeQuery = { _id: { $in: requestIDs } }
            if (req.Role === "Manager") preScopeQuery.employee = { $in: managerPrimarySubIds }
            else if (req.Role !== "Admin") preScopeQuery.organizationID = { $in: allowedOrgIDs }

            const targets = await GenerateRequest.find(preScopeQuery).select("employee requesttitle").lean()
            const deviceRequestCounts = new Map()
            for (const t of targets) {
                if (!isDeviceRequest(t.requesttitle)) continue
                const key = String(t.employee)
                deviceRequestCounts.set(key, (deviceRequestCounts.get(key) || 0) + 1)
            }
            const hasDuplicateEmployee = [...deviceRequestCounts.values()].some(count => count > 1)
            if (hasDuplicateEmployee) {
                return res.status(400).json({
                    success: false,
                    message: "This selection includes more than one device request for the same employee — only one device can be active per employee. Approve them one at a time."
                })
            }
        }

        const results = []
        const errors = []

        for (const requestID of requestIDs) {
            try {
                const updateData = {
                    approvedby: req.HRid || req.AdminId || req.EMid || req.userId,
                    status: status,
                    approvalDate: new Date()
                }

                if (req.Role === "Admin") {
                    updateData.approvedByType = "Admin"
                } else if (req.Role === "Manager") {
                    updateData.approvedByType = "Employee"
                } else {
                    updateData.approvedByType = "HumanResources"
                }

                if (status === "Rejected") {
                    updateData.remark = remark.trim()
                } else {
                    updateData.remark = ""
                }

                const scopeQuery = { _id: requestID }
                if (req.Role === "Manager") scopeQuery.employee = { $in: managerPrimarySubIds }
                else if (req.Role !== "Admin") scopeQuery.organizationID = { $in: allowedOrgIDs }

                // Same self-approval guard as HandleUpdateRequestByHR.
                if (status === "Approved" && req.Role !== "Admin" && req.Role !== "Manager" && req.HRid) {
                    const target = await GenerateRequest.findOne(scopeQuery).select("employee requesttitle").lean()
                    if (target && isDeviceRequest(target.requesttitle) &&
                        await isOwnEmployeeProfile({ hrId: req.HRid, employeeId: target.employee })) {
                        errors.push({ id: requestID, message: OWN_DEVICE_APPROVAL_MESSAGE })
                        continue
                    }
                }

                const request = await GenerateRequest.findOneAndUpdate(scopeQuery, updateData, { new: true })

                if (request) {
                    // Update device info if approved
                    if (isDeviceRequest(request.requesttitle) && status === "Approved") {
                        const deviceInfo = parseDeviceContent(request.requestconent)
                        if (deviceInfo.deviceId) {
                            deviceInfo.approvedAt = new Date();
                            deviceInfo.approvedBy = updateData.approvedby;
                            deviceInfo.approvedByType = updateData.approvedByType;
                            if (deviceInfo.fcmToken) deviceInfo.fcmLastSeenAt = new Date();
                            await Employee.findByIdAndUpdate(request.employee, { device: deviceInfo })
                            await autoRejectOtherPendingDeviceRequests(request.employee, request._id, {
                                approvedby: updateData.approvedby,
                                approvedByType: updateData.approvedByType
                            });
                        }
                    }
                    results.push(request._id)
                } else {
                    errors.push({ id: requestID, message: "Request not found" })
                }
            } catch (err) {
                errors.push({ id: requestID, message: err.message })
            }
        }

        logAction(req, "BULK_UPDATE", "Request", null, "GenerateRequest", {},
            { status, count: results.length },
            `Bulk request ${status}: ${results.length}/${requestIDs.length} processed`)

        return res.status(200).json({
            success: true,
            message: `Processed ${requestIDs.length} requests`,
            results,
            errors
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

export const HandleDeleteRequest = async (req, res) => {
    try {
        const { requestID } = req.params
        const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md
        const query = req.Role === "Admin" ? { _id: requestID } : { _id: requestID, organizationID: { $in: allowedOrgIDs } }
        const request = await GenerateRequest.findOne(query)

        if (!request) {
            return res.status(404).json({ success: false, message: "Request not found" })
        }

        const employee = await Employee.findById(request.employee)

        if (employee) {
            const index = employee.generaterequest.indexOf(requestID)
            if (index !== -1) {
                employee.generaterequest.splice(index, 1)
            }

            // If this is a Device Approval request FOR THE DEVICE CURRENTLY ON FILE, clear it
            // too, so it doesn't keep appearing in the Employee edit dialog after deletion.
            if (isDeviceRequest(request.requesttitle)) {
                let requestDeviceId = null;
                if (request.requestconent) {
                    const parts = String(request.requestconent).split(",");
                    for (const part of parts) {
                        const colonIdx = part.indexOf(":");
                        if (colonIdx === -1) continue;
                        const k = part.slice(0, colonIdx).trim().toLowerCase();
                        const v = part.slice(colonIdx + 1).trim();
                        if (k.includes("deviceid")) {
                            requestDeviceId = v;
                            break;
                        }
                    }
                }
                const empDeviceId = employee.device?.deviceId;
                // Only clear on a POSITIVE id match. This used to also clear when the id
                // couldn't be parsed at all ("legacy/missing" fallback) — that silently wiped
                // a DIFFERENT, currently-approved device (deviceId, approvedAt, fcmToken —
                // the whole sub-document) the moment an unrelated old/legacy request row was
                // deleted, deregistering a device that had nothing to do with the one deleted.
                if (requestDeviceId && empDeviceId && empDeviceId === requestDeviceId) {
                    employee.device = undefined;
                }
            }

            await employee.save()
        }

        logAction(req, "DELETE", "Request", requestID, "GenerateRequest", request.toObject(), {},
            `Request "${request.requesttitle}" deleted`)

        await request.deleteOne()

        return res.status(200).json({ success: true, message: "Request deleted successfully" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

// Employee cancels their OWN request — self-service, ownership-scoped, Pending-only
// (mirrors WFHODRequest.controller.js's HandleDeleteMyWFHODRequest). Employees previously
// had no way to withdraw a mis-filed general/device request short of asking HR to delete it.
export const HandleDeleteMyRequest = async (req, res) => {
    try {
        const { requestID } = req.params
        const employeeId = req.EMid

        const request = await GenerateRequest.findOne({ _id: requestID, employee: employeeId })
        if (!request) {
            return res.status(404).json({ success: false, message: "Request not found" })
        }
        if (request.status !== 'Pending') {
            return res.status(400).json({ success: false, message: "Only pending requests can be cancelled" })
        }

        const employee = await Employee.findById(employeeId)
        if (employee) {
            const index = employee.generaterequest.indexOf(requestID)
            if (index !== -1) {
                employee.generaterequest.splice(index, 1)
            }

            // Device Approval requests tentatively stage the device on the employee while
            // pending — clear it on self-cancel too, same as the HR-side delete path above.
            // Only on a POSITIVE id match — see the comment in HandleDeleteRequest above for
            // why an unparseable/legacy request must never wipe a DIFFERENT device on file.
            if (isDeviceRequest(request.requesttitle)) {
                let requestDeviceId = null;
                if (request.requestconent) {
                    const parts = String(request.requestconent).split(",");
                    for (const part of parts) {
                        const colonIdx = part.indexOf(":");
                        if (colonIdx === -1) continue;
                        const k = part.slice(0, colonIdx).trim().toLowerCase();
                        const v = part.slice(colonIdx + 1).trim();
                        if (k.includes("deviceid")) {
                            requestDeviceId = v;
                            break;
                        }
                    }
                }
                const empDeviceId = employee.device?.deviceId;
                if (requestDeviceId && empDeviceId && empDeviceId === requestDeviceId) {
                    employee.device = undefined;
                }
            }

            await employee.save()
        }

        logAction(req, "DELETE", "Request", requestID, "GenerateRequest", request.toObject(), {},
            `Request "${request.requesttitle}" cancelled by employee`)

        await request.deleteOne()

        return res.status(200).json({ success: true, message: "Request cancelled successfully" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

export const HandleManagerDeleteRequest = async (req, res) => {
    try {
        const { requestID } = req.params
        const { allIDs } = await resolveManagedEmployeeIDs(req.EMid)
        const request = await GenerateRequest.findOne({ _id: requestID, employee: { $in: allIDs } })

        if (!request) {
            return res.status(404).json({ success: false, message: "Request not found or not in your team" })
        }

        const employee = await Employee.findById(request.employee)
        if (employee) {
            const index = employee.generaterequest.indexOf(requestID)
            if (index !== -1) employee.generaterequest.splice(index, 1)

            // Only on a POSITIVE id match — see the comment in HandleDeleteRequest above for
            // why an unparseable/legacy request must never wipe a DIFFERENT device on file.
            if (isDeviceRequest(request.requesttitle)) {
                let requestDeviceId = null
                if (request.requestconent) {
                    const parts = String(request.requestconent).split(",")
                    for (const part of parts) {
                        const colonIdx = part.indexOf(":")
                        if (colonIdx === -1) continue
                        const k = part.slice(0, colonIdx).trim().toLowerCase()
                        const v = part.slice(colonIdx + 1).trim()
                        if (k.includes("deviceid")) { requestDeviceId = v; break }
                    }
                }
                const empDeviceId = employee.device?.deviceId
                if (requestDeviceId && empDeviceId && empDeviceId === requestDeviceId) {
                    employee.device = undefined
                }
            }
            await employee.save()
        }

        logAction(req, "DELETE", "Request", requestID, "GenerateRequest", request.toObject(), {},
            `Manager deleted request "${request.requesttitle}"`)

        await request.deleteOne()
        return res.status(200).json({ success: true, message: "Request deleted successfully" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

export const HandleRequestDeviceChange = async (req, res) => {
    try {
        const { email, password, deviceId, deviceModel, deviceName, osVersion, fcmToken, fcmPlatform, appVersion } = req.body

        if (!email || !password || !deviceId) {
            return res.status(400).json({ success: false, message: "Email, password and device info are required" })
        }

        const loginIdentifier = email.trim()
        const queryConditions = loginIdentifier.includes("@")
            ? [{ email: loginIdentifier }]
            : [{ contactnumber: loginIdentifier }]

        const employee = await Employee.findOne({ $or: queryConditions, status: "Active" })
        if (!employee) {
            return res.status(404).json({ success: false, message: "Invalid credentials" })
        }

        const isMatch = await bcrypt.compare(password.trim(), employee.password)
        if (!isMatch) {
            return res.status(401).json({ success: false, message: "Invalid credentials" })
        }

        const existingRequest = await GenerateRequest.findOne({
            requesttitle: { $in: DEVICE_REQUEST_TITLES },
            employee: employee._id,
            status: "Pending"
        })

        if (existingRequest) {
            return res.status(200).json({
                success: true,
                isDeviceChangePending: true,
                message: "Device change request is already pending. Please wait for approval."
            })
        }

        // Build requestconent — include FCM token if provided so it's captured on approval.
        // Note: fcmToken is a server-to-FCM secret-ish identifier; keeping it inside the
        // request payload is acceptable because the field is server-side only and the
        // request body is parsed back on approval (see HandleUpdateGenerateRequestStatus).
        const contentParts = [
            `DeviceId: ${deviceId}`,
            `Model: ${deviceModel || "Unknown"}`,
            `Name: ${deviceName || "Unknown"}`,
            `OS: ${osVersion || "Unknown"}`,
        ]
        if (fcmToken) contentParts.push(`FcmToken: ${fcmToken}`)
        if (fcmPlatform) contentParts.push(`FcmPlatform: ${fcmPlatform}`)
        if (appVersion) contentParts.push(`AppVersion: ${appVersion}`)

        await GenerateRequest.create({
            requesttitle: "Device Change Request",
            requestconent: contentParts.join(", "),
            employee: employee._id,
            department: employee.department,
            organizationID: employee.organizationID?._id || employee.organizationID,
            category: "Device"
        })

        return res.status(200).json({
            success: true,
            message: "Device change request sent successfully. Please wait for HR/Manager/Admin approval."
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}