import mongoose from "mongoose"
import { HolidayCalendar } from "../models/HolidayCalendar.model.js"
import { HolidayCalendarAssignment } from "../models/HolidayCalendarAssignment.model.js"
import { RestrictedHolidayOptIn } from "../models/RestrictedHolidayOptIn.model.js"
import { Holiday } from "../models/Holiday.model.js"
import { Employee } from "../models/Employee.model.js"
import { Admin } from "../models/Admin.model.js"
import { HumanResources } from "../models/HR.model.js"
import { guardOrgScope, resolveListOrgIds } from "../utils/orgScopeGuard.js"
import { logAction } from "../utils/logger.js"
import { buildHolidayIndex, normalizeHolidayDate } from "../utils/holidayResolver.js"
import { fillDeputedHostFields } from "../utils/deputationVisibility.js"
import { HOLIDAY_SCOPE_TYPES, HOLIDAY_SCOPE_FIELD } from "../config/enums.js"

// ─────────────────────────────────────────────────────────────────────────────
//  HolidayCalendar + assignment + restricted-holiday endpoints.
//
//  Reuses HOLIDAY_MANAGE rather than minting new permission keys — a calendar IS
//  the yearly holiday calendar that key already names, and splitting it would mean
//  every existing role loses half the screen on deploy.
// ─────────────────────────────────────────────────────────────────────────────

const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const parsePaging = (req) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1)
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 25))
    const search = (req.query.search || "").trim()
    return { page, limit, search }
}

/**
 * Acting user's display name for the audit fields. `createdBy`/`updatedBy` ref
 * HumanResources, so an Admin stores a null id with type "Admin" — putting an Admin
 * _id in an HR ref would break populate.
 *
 * ⚠️ This is the THIRD copy of this helper (LeavePlan.controller.js and
 * Probation.controller.js each have one). They are not interchangeable: LeavePlan
 * nulls the id for Admin, Probation keeps it. Unifying them changes what those two
 * modules write to their audit fields, so it belongs in its own task rather than
 * riding along here.
 */
const resolveActor = async (req) => {
    if (req.AdminId) {
        const a = await Admin.findById(req.AdminId).select("firstname lastname email").lean()
        const name = a ? `${a.firstname || ""} ${a.lastname || ""}`.trim() || a.email || "Admin" : "Admin"
        return { id: null, type: "Admin", name }
    }
    if (req.HRid) {
        const h = await HumanResources.findById(req.HRid).select("firstname lastname email").lean()
        const name = h ? `${h.firstname || ""} ${h.lastname || ""}`.trim() || h.email || "HR" : "HR"
        return { id: req.HRid, type: "HumanResources", name }
    }
    return { id: null, type: "HumanResources", name: req.Role || "System" }
}

const actorFields = async (req, forUpdate = false) => {
    const actor = await resolveActor(req)
    return forUpdate
        ? { updatedBy: actor.id, updatedByType: actor.type, updatedByName: actor.name }
        : { createdBy: actor.id, createdByType: actor.type, createdByName: actor.name }
}

/** Org a write should land on. Admin has NO req.ORGID, so the body must supply it;
 *  an HR is pinned to their own org unless they pass one inside their scope. */
const resolveWriteOrg = async (req, res, bodyOrgID) => {
    const target = req.ORGID || bodyOrgID
    if (!target) {
        res.status(400).json({ success: false, message: "Organization is required" })
        return null
    }
    // Even with req.ORGID set, an explicit body org must be inside the caller's scope —
    // otherwise an HR in a group could plant a calendar on a sibling company.
    if (bodyOrgID && bodyOrgID.toString() !== target.toString()) {
        if (!(await guardOrgScope(req, res, bodyOrgID))) return null
        return bodyOrgID
    }
    if (!(await guardOrgScope(req, res, target))) return null
    return target
}

// ── Calendars ───────────────────────────────────────────────────────────────

export const HandleCreateCalendar = async (req, res) => {
    try {
        const { name, code, description, organizationID, isDefault, restrictedHolidayQuota } = req.body

        if (!name || !name.trim()) {
            return res.status(400).json({ success: false, message: "Calendar name is required" })
        }

        const orgID = await resolveWriteOrg(req, res, organizationID)
        if (!orgID) return

        const quota = Number(restrictedHolidayQuota) || 0
        if (quota < 0) {
            return res.status(400).json({ success: false, message: "Restricted holiday quota cannot be negative" })
        }

        const wantsDefault = isDefault === true || isDefault === "true"
        if (wantsDefault) {
            // One default per org — demote the incumbent first so the partial unique
            // index cannot reject the insert.
            await HolidayCalendar.updateMany(
                { organizationID: orgID, isDefault: true },
                { $set: { isDefault: false } }
            )
        }

        const calendar = await HolidayCalendar.create({
            name: name.trim(),
            code: (code || "").trim(),
            description: description || "",
            organizationID: orgID,
            isDefault: wantsDefault,
            restrictedHolidayQuota: quota,
            isActive: true,
            ...(await actorFields(req)),
        })

        logAction(req, "CREATE", "HolidayCalendar", calendar._id, "HolidayCalendar", null, calendar.toObject(), `Holiday calendar created: ${calendar.name}`)

        const populated = await HolidayCalendar.findById(calendar._id).populate("organizationID", "name").lean()
        return res.status(201).json({ success: true, message: "Holiday calendar created successfully", data: populated })
    } catch (error) {
        if (error?.code === 11000) {
            return res.status(409).json({ success: false, message: "A calendar with this name already exists for this organization" })
        }
        return res.status(500).json({ success: false, message: error.message })
    }
}

export const HandleListCalendars = async (req, res) => {
    try {
        const { page, limit, search } = parsePaging(req)
        const orgIDs = await resolveListOrgIds(req, req.query.organizationID)

        const query = {}
        if (orgIDs !== null) query.organizationID = { $in: orgIDs }
        if (req.query.isActive !== undefined && req.query.isActive !== "all") {
            query.isActive = req.query.isActive === "true" || req.query.isActive === true
        }
        if (search) {
            const rx = new RegExp(escapeRx(search), "i")
            query.$or = [{ name: rx }, { code: rx }, { description: rx }]
        }

        const [total, calendars] = await Promise.all([
            HolidayCalendar.countDocuments(query),
            HolidayCalendar.find(query)
                .populate("organizationID", "name")
                .sort({ isDefault: -1, name: 1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
        ])

        // Holiday + assignment counts for the rows on THIS page only.
        const ids = calendars.map(c => c._id)
        const [holidayCounts, assignmentCounts] = await Promise.all([
            ids.length ? Holiday.aggregate([
                { $match: { calendarID: { $in: ids } } },
                { $group: { _id: "$calendarID", n: { $sum: 1 }, restricted: { $sum: { $cond: [{ $eq: ["$isRestricted", true] }, 1, 0] } } } },
            ]) : [],
            ids.length ? HolidayCalendarAssignment.aggregate([
                { $match: { calendarID: { $in: ids }, isActive: true } },
                { $group: { _id: "$calendarID", n: { $sum: 1 } } },
            ]) : [],
        ])
        const hMap = new Map(holidayCounts.map(r => [r._id.toString(), r]))
        const aMap = new Map(assignmentCounts.map(r => [r._id.toString(), r.n]))

        const data = calendars.map(c => ({
            ...c,
            holidayCount: hMap.get(c._id.toString())?.n || 0,
            restrictedCount: hMap.get(c._id.toString())?.restricted || 0,
            assignmentCount: aMap.get(c._id.toString()) || 0,
        }))

        return res.status(200).json({
            success: true,
            message: "Holiday calendars retrieved successfully",
            data,
            meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** Picker feed. `/active` never `/all` — see the standing rule: `/all` variants
 *  routinely omit rows a plain "HR" may read, giving Owner an empty dropdown. */
export const HandleListActiveCalendars = async (req, res) => {
    try {
        const orgIDs = await resolveListOrgIds(req, req.query.organizationID)
        const query = { isActive: true }
        if (orgIDs !== null) query.organizationID = { $in: orgIDs }

        const calendars = await HolidayCalendar.find(query)
            .select("name code organizationID isDefault restrictedHolidayQuota")
            .populate("organizationID", "name")
            .sort({ isDefault: -1, name: 1 })
            .lean()

        return res.status(200).json({ success: true, message: "Active calendars retrieved", data: calendars })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

export const HandleGetCalendar = async (req, res) => {
    try {
        const { calendarID } = req.params
        if (!mongoose.isValidObjectId(calendarID)) {
            return res.status(400).json({ success: false, message: "Invalid calendar id" })
        }
        const calendar = await HolidayCalendar.findById(calendarID).populate("organizationID", "name").lean()
        if (!calendar) return res.status(404).json({ success: false, message: "Holiday calendar not found" })
        if (!(await guardOrgScope(req, res, calendar.organizationID?._id || calendar.organizationID))) return

        return res.status(200).json({ success: true, message: "Holiday calendar found", data: calendar })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

export const HandleUpdateCalendar = async (req, res) => {
    try {
        const { calendarID } = req.params
        if (!mongoose.isValidObjectId(calendarID)) {
            return res.status(400).json({ success: false, message: "Invalid calendar id" })
        }
        const existing = await HolidayCalendar.findById(calendarID).lean()
        if (!existing) return res.status(404).json({ success: false, message: "Holiday calendar not found" })
        if (!(await guardOrgScope(req, res, existing.organizationID))) return

        const { name, code, description, isDefault, isActive, restrictedHolidayQuota } = req.body
        const update = { ...(await actorFields(req, true)) }
        if (name !== undefined) {
            if (!name.trim()) return res.status(400).json({ success: false, message: "Calendar name cannot be empty" })
            update.name = name.trim()
        }
        if (code !== undefined) update.code = (code || "").trim()
        if (description !== undefined) update.description = description
        if (restrictedHolidayQuota !== undefined) {
            const q = Number(restrictedHolidayQuota)
            if (!Number.isFinite(q) || q < 0) {
                return res.status(400).json({ success: false, message: "Restricted holiday quota must be zero or more" })
            }
            update.restrictedHolidayQuota = q
        }

        if (isActive !== undefined) {
            const nextActive = isActive === true || isActive === "true"
            // Deactivating the org default would silently drop every employee that
            // resolves through it back to "no calendar". Refuse rather than surprise.
            if (!nextActive && existing.isDefault) {
                return res.status(400).json({
                    success: false,
                    message: "The default calendar cannot be deactivated. Make another calendar the default first.",
                })
            }
            update.isActive = nextActive
        }

        if (isDefault !== undefined) {
            const wantsDefault = isDefault === true || isDefault === "true"
            if (wantsDefault && !existing.isDefault) {
                await HolidayCalendar.updateMany(
                    { organizationID: existing.organizationID, isDefault: true, _id: { $ne: existing._id } },
                    { $set: { isDefault: false } }
                )
                update.isDefault = true
            } else if (!wantsDefault && existing.isDefault) {
                // Refuse to leave an org with no default — the fallback every
                // unassigned employee lands on would vanish.
                return res.status(400).json({
                    success: false,
                    message: "This organization must have a default calendar. Mark another calendar as default instead.",
                })
            }
        }

        const updated = await HolidayCalendar.findByIdAndUpdate(calendarID, update, { new: true })
            .populate("organizationID", "name")
        logAction(req, "UPDATE", "HolidayCalendar", calendarID, "HolidayCalendar", existing, updated.toObject(), `Holiday calendar updated: ${updated.name}`)

        return res.status(200).json({ success: true, message: "Holiday calendar updated successfully", data: updated })
    } catch (error) {
        if (error?.code === 11000) {
            return res.status(409).json({ success: false, message: "A calendar with this name already exists for this organization" })
        }
        return res.status(500).json({ success: false, message: error.message })
    }
}

export const HandleDeleteCalendar = async (req, res) => {
    try {
        const { calendarID } = req.params
        if (!mongoose.isValidObjectId(calendarID)) {
            return res.status(400).json({ success: false, message: "Invalid calendar id" })
        }
        const calendar = await HolidayCalendar.findById(calendarID).lean()
        if (!calendar) return res.status(404).json({ success: false, message: "Holiday calendar not found" })
        if (!(await guardOrgScope(req, res, calendar.organizationID))) return

        if (calendar.isDefault) {
            return res.status(400).json({
                success: false,
                message: "The default calendar cannot be deleted. Make another calendar the default first.",
            })
        }

        // Refuse while it still holds holidays or is still assigned — deleting would
        // silently move those employees onto the org default and change their pay.
        const [holidayCount, assignmentCount] = await Promise.all([
            Holiday.countDocuments({ calendarID }),
            HolidayCalendarAssignment.countDocuments({ calendarID, isActive: true }),
        ])
        if (holidayCount > 0 || assignmentCount > 0) {
            const parts = []
            if (holidayCount) parts.push(`${holidayCount} holiday${holidayCount === 1 ? "" : "s"}`)
            if (assignmentCount) parts.push(`${assignmentCount} active assignment${assignmentCount === 1 ? "" : "s"}`)
            return res.status(400).json({
                success: false,
                message: `This calendar still has ${parts.join(" and ")}. Move or remove them first, or mark the calendar inactive.`,
            })
        }

        await HolidayCalendar.findByIdAndDelete(calendarID)
        logAction(req, "DELETE", "HolidayCalendar", calendarID, "HolidayCalendar", calendar, null, `Holiday calendar deleted: ${calendar.name}`)

        return res.status(200).json({ success: true, message: "Holiday calendar deleted successfully" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ── Assignments ─────────────────────────────────────────────────────────────

/** Validate + normalise the scope payload. Returns { error } or { patch }. */
const buildScopePatch = (scopeType, body) => {
    if (!HOLIDAY_SCOPE_TYPES.includes(scopeType)) {
        return { error: `Scope type must be one of: ${HOLIDAY_SCOPE_TYPES.join(", ")}` }
    }
    const field = HOLIDAY_SCOPE_FIELD[scopeType]
    const raw = body[field]
    const values = Array.isArray(raw) ? raw.filter(v => v !== null && v !== undefined && v !== "") : []
    if (!values.length) {
        return { error: `Select at least one ${scopeType.toLowerCase()} for this assignment` }
    }
    if (scopeType === "Location") {
        return { patch: { scopeType, locations: values.map(v => String(v).trim()).filter(Boolean) } }
    }
    const bad = values.filter(v => !mongoose.isValidObjectId(v))
    if (bad.length) return { error: `Invalid ${scopeType.toLowerCase()} selection` }
    return { patch: { scopeType, [field]: values } }
}

export const HandleCreateAssignment = async (req, res) => {
    try {
        const { calendarID, scopeType, name, priority, organizationID } = req.body

        if (!mongoose.isValidObjectId(calendarID)) {
            return res.status(400).json({ success: false, message: "A holiday calendar is required" })
        }
        const calendar = await HolidayCalendar.findById(calendarID).lean()
        if (!calendar) return res.status(404).json({ success: false, message: "Holiday calendar not found" })
        if (!(await guardOrgScope(req, res, calendar.organizationID))) return

        const { error, patch } = buildScopePatch(scopeType, req.body)
        if (error) return res.status(400).json({ success: false, message: error })

        // The assignment lives on the org it is DECLARED at (which may be a group
        // parent, so one rule covers every child), defaulting to the calendar's org.
        const orgID = organizationID || req.ORGID || calendar.organizationID
        if (organizationID && !(await guardOrgScope(req, res, organizationID))) return

        const assignment = await HolidayCalendarAssignment.create({
            calendarID,
            organizationID: orgID,
            name: (name || "").trim(),
            priority: Number.isFinite(Number(priority)) ? Number(priority) : 100,
            isActive: true,
            ...patch,
            ...(await actorFields(req)),
        })

        logAction(req, "CREATE", "HolidayCalendarAssignment", assignment._id, "HolidayCalendar", null, assignment.toObject(), `Holiday calendar assigned: ${calendar.name} → ${scopeType}`)

        // Populated the same way HandleListAssignments returns rows — an unpopulated
        // response would unshift raw ObjectIds into the frontend list and render every
        // name (calendar/org/department/designation/employee) blank until a refetch.
        const populated = await HolidayCalendarAssignment.findById(assignment._id)
            .populate("calendarID", "name isDefault")
            .populate("organizationID", "name")
            .populate("departmentIDs", "name")
            .populate("designationIDs", "name")
            .populate("employeeIDs", "firstname lastname empCode")
            .lean()

        return res.status(201).json({ success: true, message: "Assignment created successfully", data: populated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

export const HandleListAssignments = async (req, res) => {
    try {
        const { page, limit, search } = parsePaging(req)
        const orgIDs = await resolveListOrgIds(req, req.query.organizationID)

        const query = {}
        if (orgIDs !== null) query.organizationID = { $in: orgIDs }
        if (req.query.calendarID && mongoose.isValidObjectId(req.query.calendarID)) {
            query.calendarID = req.query.calendarID
        }
        if (req.query.scopeType && HOLIDAY_SCOPE_TYPES.includes(req.query.scopeType)) {
            query.scopeType = req.query.scopeType
        }
        if (search) query.name = new RegExp(escapeRx(search), "i")

        const [total, assignments] = await Promise.all([
            HolidayCalendarAssignment.countDocuments(query),
            HolidayCalendarAssignment.find(query)
                .populate("calendarID", "name isDefault")
                .populate("organizationID", "name")
                .populate("departmentIDs", "name")
                .populate("designationIDs", "name")
                .populate("employeeIDs", "firstname lastname empCode")
                .sort({ scopeType: 1, priority: 1, createdAt: 1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
        ])

        return res.status(200).json({
            success: true,
            message: "Assignments retrieved successfully",
            data: assignments,
            meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

export const HandleUpdateAssignment = async (req, res) => {
    try {
        const { assignmentID } = req.params
        if (!mongoose.isValidObjectId(assignmentID)) {
            return res.status(400).json({ success: false, message: "Invalid assignment id" })
        }
        const existing = await HolidayCalendarAssignment.findById(assignmentID).lean()
        if (!existing) return res.status(404).json({ success: false, message: "Assignment not found" })
        if (!(await guardOrgScope(req, res, existing.organizationID))) return

        const update = { ...(await actorFields(req, true)) }
        const { calendarID, scopeType, name, priority, isActive } = req.body

        if (calendarID !== undefined) {
            if (!mongoose.isValidObjectId(calendarID)) {
                return res.status(400).json({ success: false, message: "Invalid calendar id" })
            }
            const calendar = await HolidayCalendar.findById(calendarID).lean()
            if (!calendar) return res.status(404).json({ success: false, message: "Holiday calendar not found" })
            if (!(await guardOrgScope(req, res, calendar.organizationID))) return
            update.calendarID = calendarID
        }
        if (scopeType !== undefined) {
            const { error, patch } = buildScopePatch(scopeType, req.body)
            if (error) return res.status(400).json({ success: false, message: error })
            Object.assign(update, patch)
        } else {
            // Scope type unchanged but the selection may have been edited — accept the
            // array for the EXISTING scope type only, so a stale array for another
            // axis cannot quietly redefine who this rule covers.
            const field = HOLIDAY_SCOPE_FIELD[existing.scopeType]
            if (field && req.body[field] !== undefined) {
                const { error, patch } = buildScopePatch(existing.scopeType, req.body)
                if (error) return res.status(400).json({ success: false, message: error })
                Object.assign(update, patch)
            }
        }
        if (name !== undefined) update.name = (name || "").trim()
        if (priority !== undefined && Number.isFinite(Number(priority))) update.priority = Number(priority)
        if (isActive !== undefined) update.isActive = isActive === true || isActive === "true"

        const updated = await HolidayCalendarAssignment.findByIdAndUpdate(assignmentID, update, { new: true })
        logAction(req, "UPDATE", "HolidayCalendarAssignment", assignmentID, "HolidayCalendar", existing, updated.toObject(), "Holiday calendar assignment updated")

        // Same reason as HandleCreateAssignment — populate so a consumer never has to
        // refetch just to render the row it was just handed back.
        const populated = await HolidayCalendarAssignment.findById(updated._id)
            .populate("calendarID", "name isDefault")
            .populate("organizationID", "name")
            .populate("departmentIDs", "name")
            .populate("designationIDs", "name")
            .populate("employeeIDs", "firstname lastname empCode")
            .lean()

        return res.status(200).json({ success: true, message: "Assignment updated successfully", data: populated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

export const HandleDeleteAssignment = async (req, res) => {
    try {
        const { assignmentID } = req.params
        if (!mongoose.isValidObjectId(assignmentID)) {
            return res.status(400).json({ success: false, message: "Invalid assignment id" })
        }
        const existing = await HolidayCalendarAssignment.findById(assignmentID).lean()
        if (!existing) return res.status(404).json({ success: false, message: "Assignment not found" })
        if (!(await guardOrgScope(req, res, existing.organizationID))) return

        await HolidayCalendarAssignment.findByIdAndDelete(assignmentID)
        logAction(req, "DELETE", "HolidayCalendarAssignment", assignmentID, "HolidayCalendar", existing, null, "Holiday calendar assignment removed")

        return res.status(200).json({ success: true, message: "Assignment removed successfully" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ── Preview: who ends up on which calendar ──────────────────────────────────

/**
 * The "show me before I trust it" screen. Runs the REAL resolver over real
 * employees, so what this shows is by construction what payroll will use — there is
 * no second implementation to drift from.
 */
export const HandlePreviewAssignments = async (req, res) => {
    try {
        const { page, limit, search } = parsePaging(req)
        const orgIDs = await resolveListOrgIds(req, req.query.organizationID)

        const empQuery = { status: "Active" }
        if (orgIDs !== null) empQuery.organizationID = { $in: orgIDs }
        if (search) {
            const rx = new RegExp(escapeRx(search), "i")
            empQuery.$or = [{ firstname: rx }, { lastname: rx }, { empCode: rx }]
        }
        if (req.query.departmentID && mongoose.isValidObjectId(req.query.departmentID)) {
            empQuery.department = req.query.departmentID
        }

        const [total, employees] = await Promise.all([
            Employee.countDocuments(empQuery),
            Employee.find(empQuery)
                .select("firstname lastname empCode organizationID department designation workLocation")
                .populate("department", "name")
                .populate("designation", "name")
                .populate("organizationID", "name")
                .sort({ firstname: 1, lastname: 1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
        ])
        await fillDeputedHostFields(employees)

        const year = parseInt(req.query.year, 10) || new Date().getUTCFullYear()
        const yearStart = new Date(Date.UTC(year, 0, 1))
        const yearEnd = new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999))
        const index = await buildHolidayIndex(employees, yearStart, yearEnd)

        const data = employees.map(e => {
            const res_ = index.resolutionFor(e._id) || {}
            return {
                _id: e._id,
                name: [e.firstname, e.lastname].filter(Boolean).join(" ").trim() || "—",
                empCode: e.empCode || "",
                organization: e.organizationID?.name || "",
                department: e.department?.name || "",
                designation: e.designation?.name || "",
                workLocation: e.workLocation || "",
                calendarID: res_.calendarID || null,
                calendarName: res_.calendarName || "",
                matchedOn: res_.isDefaultPath ? "Organization default" : (res_.scopeType || ""),
                isDefaultPath: res_.isDefaultPath !== false,
                holidayCount: index.mandatoryFor(e._id).length,
            }
        })

        return res.status(200).json({
            success: true,
            message: "Assignment preview generated",
            data,
            meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)), year },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * Per-employee resolved holiday DATES for a date range — what every attendance grid
 * / calendar widget needs and, before this endpoint existed, had no way to get.
 *
 * ⚠️ THE BUG THIS EXISTS TO FIX. `resolveAttendanceCellStatus` (utils/attendanceHelper.js,
 * the frontend's shared cell-status resolver for both Admin and HR schedulers) predates
 * this whole build. It marks a day "Holiday" by checking whether ANY holiday in the raw
 * org-wide list falls on that date AND the holiday's org is an ancestor of the employee's
 * org — a client-side reimplementation of the OLD org+ancestor union, with zero knowledge
 * of calendars, department/designation/location assignments, or which employees are on a
 * named (non-default) calendar. A department-scoped holiday therefore showed for EVERY
 * employee in the org, exactly reproducing the org-wide behaviour Phase 4 was built to
 * replace — found live, by the client, testing the very first department assignment.
 *
 * This is not fixable by teaching the client more org logic (that is what caused the bug —
 * a second implementation of resolution, drifting from the first). The fix is to stop the
 * client from resolving holidays at all: it asks the server, which runs the one real
 * resolver (buildHolidayIndex) and hands back exactly what each employee should see.
 *
 * POST, not GET: a scheduler can be showing hundreds of employees at once and a
 * comma-separated id list that long risks the URL length limits GET is subject to.
 *
 * Body: { employeeIDs: string[], startDate, endDate }
 * Response: { data: { [employeeID]: [{ _id, name, date, endDate, isOptional, isRestricted,
 *                                       isHalfDay, halfDaySession, calendarName }] } }
 */
export const HandleGetResolvedHolidays = async (req, res) => {
    try {
        const { employeeIDs, startDate, endDate } = req.body
        if (!Array.isArray(employeeIDs) || !employeeIDs.length) {
            return res.status(400).json({ success: false, message: "employeeIDs is required" })
        }
        if (!startDate || !endDate) {
            return res.status(400).json({ success: false, message: "startDate and endDate are required" })
        }
        const validIDs = employeeIDs.filter(id => mongoose.isValidObjectId(id))

        const employees = await Employee.find({ _id: { $in: validIDs } })
            .select("_id organizationID department designation workLocation")
            .lean()
        if (!employees.length) return res.status(200).json({ success: true, data: {} })

        // A caller may request employees outside their own org tree (e.g. Admin viewing
        // "All Organizations") — that is fine for READING a resolved holiday LIST (the
        // same posture as the attendance records the grid already displays), so this
        // deliberately does not guardOrgScope per employee; it would only reject the
        // exact rows the grid needs to render for a caller who can already see them via
        // the attendance/employee list endpoints that gated this page in the first place.

        const index = await buildHolidayIndex(employees, new Date(startDate), new Date(endDate))

        const data = {}
        for (const emp of employees) {
            data[emp._id.toString()] = index.listFor(emp._id).map(h => ({
                _id: h._id,
                name: h.name,
                date: h.date,
                endDate: h.endDate || null,
                isOptional: h.isOptional === true || h.isOptional === "true",
                isRestricted: h.isRestricted === true,
                isHalfDay: h.isHalfDay === true,
                halfDaySession: h.halfDaySession || null,
                isMandatory: h.isMandatory === true,
            }))
        }

        return res.status(200).json({ success: true, message: "Resolved holidays retrieved", data })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** Distinct Employee.workLocation values, so the Location picker offers what is
 *  actually recorded instead of a free-text box nobody can match. */
export const HandleListWorkLocations = async (req, res) => {
    try {
        const orgIDs = await resolveListOrgIds(req, req.query.organizationID)
        const match = { workLocation: { $nin: [null, ""] }, status: "Active" }
        if (orgIDs !== null) match.organizationID = { $in: orgIDs.map(id => new mongoose.Types.ObjectId(id)) }

        const rows = await Employee.aggregate([
            { $match: match },
            { $group: { _id: "$workLocation", employeeCount: { $sum: 1 } } },
            { $sort: { _id: 1 } },
        ])

        return res.status(200).json({
            success: true,
            message: "Work locations retrieved",
            data: rows.map(r => ({ value: r._id, employeeCount: r.employeeCount })),
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ── Restricted holidays (employee-facing) ───────────────────────────────────

/** The employee whose restricted holidays are in play. params → query → own token,
 *  matching the req.EMid precedence rule used across the codebase. */
const resolveTargetEmployeeID = (req) =>
    req.params.employeeID || req.query.employeeID || req.EMid

/**
 * "Which restricted holidays can I claim, how many, and what have I claimed?"
 * Resolved through the SAME index payroll uses, so the options offered are exactly
 * the ones on the employee's own calendar.
 */
export const HandleGetRestrictedHolidays = async (req, res) => {
    try {
        const employeeID = resolveTargetEmployeeID(req)
        if (!mongoose.isValidObjectId(employeeID)) {
            return res.status(400).json({ success: false, message: "Employee not identified" })
        }
        const employee = await Employee.findById(employeeID)
            .select("_id organizationID department designation workLocation firstname lastname")
            .lean()
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" })

        // An HR/Admin reading somebody else's list must be in scope for that org.
        if (req.EMid?.toString() !== employeeID.toString()) {
            if (!(await guardOrgScope(req, res, employee.organizationID))) return
        }

        const year = parseInt(req.query.year, 10) || new Date().getUTCFullYear()
        const yearStart = new Date(Date.UTC(year, 0, 1))
        const yearEnd = new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999))

        // includeRestricted:false — we want every RH the calendar OFFERS here, not
        // only the ones already claimed (which is what the payroll view returns).
        const index = await buildHolidayIndex([employee], yearStart, yearEnd, { includeRestricted: false })
        const resolution = index.resolutionFor(employee._id) || {}
        const quota = resolution.restrictedHolidayQuota || 0

        const offered = index.listFor(employee._id).filter(h => h.isRestricted === true)
        const claims = await RestrictedHolidayOptIn.find({
            employeeID: employee._id,
            year,
        }).select("holidayID claimedAt").lean()
        const claimedIDs = new Set(claims.map(c => c.holidayID.toString()))

        return res.status(200).json({
            success: true,
            message: "Restricted holidays retrieved",
            data: offered.map(h => ({
                _id: h._id,
                name: h.name,
                date: h.date,
                endDate: h.endDate || null,
                description: h.description || "",
                isHalfDay: h.isHalfDay === true,
                halfDaySession: h.halfDaySession || null,
                claimed: claimedIDs.has(h._id.toString()),
            })),
            meta: {
                year,
                quota,
                claimed: claimedIDs.size,
                remaining: Math.max(0, quota - claimedIDs.size),
                calendarID: resolution.calendarID || null,
                calendarName: resolution.calendarName || "",
            },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

export const HandleClaimRestrictedHoliday = async (req, res) => {
    try {
        const { holidayID } = req.params
        const employeeID = resolveTargetEmployeeID(req)
        if (!mongoose.isValidObjectId(holidayID) || !mongoose.isValidObjectId(employeeID)) {
            return res.status(400).json({ success: false, message: "Invalid request" })
        }

        const employee = await Employee.findById(employeeID)
            .select("_id organizationID department designation workLocation")
            .lean()
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" })
        if (req.EMid?.toString() !== employeeID.toString()) {
            if (!(await guardOrgScope(req, res, employee.organizationID))) return
        }

        const holiday = await Holiday.findById(holidayID).lean()
        if (!holiday) return res.status(404).json({ success: false, message: "Holiday not found" })
        if (holiday.isRestricted !== true) {
            return res.status(400).json({ success: false, message: "This holiday is not a restricted holiday" })
        }

        const year = normalizeHolidayDate(holiday.date).getUTCFullYear()
        const yearStart = new Date(Date.UTC(year, 0, 1))
        const yearEnd = new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999))

        // The holiday must be ON THIS EMPLOYEE'S calendar — otherwise anyone could
        // claim a restricted day belonging to a department they are not in.
        const index = await buildHolidayIndex([employee], yearStart, yearEnd, { includeRestricted: false })
        const onMyCalendar = index.listFor(employee._id).some(h => h._id.toString() === holidayID.toString())
        if (!onMyCalendar) {
            return res.status(403).json({ success: false, message: "This restricted holiday is not available on your holiday calendar" })
        }

        const resolution = index.resolutionFor(employee._id) || {}
        const quota = resolution.restrictedHolidayQuota || 0
        if (quota <= 0) {
            return res.status(400).json({ success: false, message: "Your holiday calendar does not allow restricted holidays" })
        }

        const alreadyClaimed = await RestrictedHolidayOptIn.countDocuments({
            employeeID: employee._id,
            year,
            holidayID: { $ne: holidayID },
        })
        if (alreadyClaimed >= quota) {
            return res.status(400).json({
                success: false,
                message: `You have already used all ${quota} restricted holiday${quota === 1 ? "" : "s"} for ${year}.`,
            })
        }

        try {
            await RestrictedHolidayOptIn.updateOne(
                { employeeID: employee._id, holidayID },
                {
                    $setOnInsert: {
                        employeeID: employee._id,
                        holidayID,
                        calendarID: resolution.calendarID || null,
                        organizationID: employee.organizationID,
                        year,
                        holidayDate: normalizeHolidayDate(holiday.date),
                        claimedAt: new Date(),
                    },
                },
                { upsert: true }
            )
        } catch (e) {
            // Two concurrent claims both miss the row and both insert; the unique index
            // rejects the loser. The winner's row is exactly what we wanted, so treat
            // the duplicate as success rather than 500ing a double-clicked button.
            if (e?.code !== 11000) throw e
        }

        logAction(req, "CREATE", "RestrictedHolidayOptIn", holidayID, "Holiday", null, { employeeID, holidayID, year }, `Restricted holiday claimed: ${holiday.name}`)

        return res.status(200).json({
            success: true,
            message: `${holiday.name} claimed`,
            meta: { quota, claimed: alreadyClaimed + 1, remaining: Math.max(0, quota - alreadyClaimed - 1) },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

export const HandleReleaseRestrictedHoliday = async (req, res) => {
    try {
        const { holidayID } = req.params
        const employeeID = resolveTargetEmployeeID(req)
        if (!mongoose.isValidObjectId(holidayID) || !mongoose.isValidObjectId(employeeID)) {
            return res.status(400).json({ success: false, message: "Invalid request" })
        }

        const claim = await RestrictedHolidayOptIn.findOne({ employeeID, holidayID }).lean()
        if (!claim) return res.status(404).json({ success: false, message: "You have not claimed this holiday" })
        if (req.EMid?.toString() !== employeeID.toString()) {
            if (!(await guardOrgScope(req, res, claim.organizationID))) return
        }

        // Releasing a day that has already passed would retroactively turn it into a
        // working day (and an absence) on a month that may already be paid.
        if (normalizeHolidayDate(claim.holidayDate) < normalizeHolidayDate(new Date())) {
            return res.status(400).json({ success: false, message: "A restricted holiday that has already passed cannot be released" })
        }

        await RestrictedHolidayOptIn.deleteOne({ _id: claim._id })
        logAction(req, "DELETE", "RestrictedHolidayOptIn", holidayID, "Holiday", claim, null, "Restricted holiday released")

        return res.status(200).json({ success: true, message: "Restricted holiday released" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}
