import mongoose from "mongoose";
import { Holiday } from "../models/Holiday.model.js";
import { HolidayCalendar } from "../models/HolidayCalendar.model.js";
import { Employee } from "../models/Employee.model.js";
import { Organization } from "../models/Organization.model.js";
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds } from "../utils/hierarchy.js";
import { logAction } from "../utils/logger.js";
import { guardOrgScope, resolveScopedOrgIds, isOrgInScope } from "../utils/orgScopeGuard.js";
import { HOLIDAY_HALF_DAY_SESSIONS } from "../config/enums.js";

/** Resolve the calendar a new holiday lands on. Explicit `calendarID` wins (validated
 *  against the target org); omitted defaults to the org's own default calendar so a
 *  holiday created after Phase 4 doesn't sit in calendarID:null limbo forever — it
 *  reads identically to null (both are the org-default path) but stays consistent
 *  with rows the migration stamped. No default calendar yet → stays null, which is
 *  exactly the pre-Phase-4 behaviour. */
const resolveCalendarForWrite = async (targetOrgID, requestedCalendarID) => {
    if (requestedCalendarID) {
        if (!mongoose.isValidObjectId(requestedCalendarID)) return { error: "Invalid calendar id" };
        const cal = await HolidayCalendar.findById(requestedCalendarID).select("organizationID").lean();
        if (!cal) return { error: "Holiday calendar not found" };
        if (targetOrgID && cal.organizationID.toString() !== targetOrgID.toString()) {
            return { error: "That calendar belongs to a different organization" };
        }
        return { calendarID: requestedCalendarID };
    }
    if (!targetOrgID) return { calendarID: null };
    const def = await HolidayCalendar.findOne({ organizationID: targetOrgID, isDefault: true, isActive: true }).select("_id").lean();
    return { calendarID: def?._id || null };
};

// Create a new holiday
export const HandleCreateHoliday = async (req, res) => {
    try {
        const {
            name, date, endDate, isOptional, description, organizationID, isSystemDefault,
            calendarID, isRestricted, isHalfDay, halfDaySession, isMandatory
        } = req.body;

        if (!name) {
            return res.status(400).json({ success: false, message: "Holiday Name is required" });
        }
        if (!date) {
            return res.status(400).json({ success: false, message: "Holiday Date is required" });
        }

        // endDate must not be before startDate
        if (endDate && new Date(endDate) < new Date(date)) {
            return res.status(400).json({ success: false, message: "End date cannot be before start date" });
        }

        if (isHalfDay && endDate && new Date(endDate).getTime() !== new Date(date).getTime()) {
            return res.status(400).json({ success: false, message: "A half-day holiday cannot span multiple days" });
        }
        if (isHalfDay && !HOLIDAY_HALF_DAY_SESSIONS.includes(halfDaySession)) {
            return res.status(400).json({ success: false, message: `Half-day holidays need a session: ${HOLIDAY_HALF_DAY_SESSIONS.join(" or ")}` });
        }

        // Determine Organization ID & Normalize
        const rawOrgID = req.ORGID || organizationID;
        const normalizedOrgID = (rawOrgID === "" || rawOrgID === "null") ? null : rawOrgID;

        // Only Admin can create system defaults
        const isSystem = (isSystemDefault === true || isSystemDefault === "true") && req.Role === "Admin";

        if (!isSystem && !normalizedOrgID) {
            return res.status(400).json({ success: false, message: "Organization ID is required for non-system default holidays" });
        }

        let targetOrgID = isSystem ? null : normalizedOrgID;
        if (targetOrgID && !(await guardOrgScope(req, res, targetOrgID))) return;

        // A system-default holiday has no org, so it has no calendar either — it rides
        // the org-default path for every org via isSystemDefault, same as before.
        let resolvedCalendarID = null;
        if (!isSystem) {
            const { error, calendarID: resolved } = await resolveCalendarForWrite(targetOrgID, calendarID);
            if (error) return res.status(400).json({ success: false, message: error });
            resolvedCalendarID = resolved;
        }

        const holiday = await Holiday.create({
            name,
            date: new Date(date),
            endDate: endDate ? new Date(endDate) : null,
            isOptional: isOptional || false,
            description: description || "",
            organizationID: targetOrgID,
            isSystemDefault: isSystem,
            calendarID: resolvedCalendarID,
            isRestricted: isRestricted === true || isRestricted === "true",
            isHalfDay: isHalfDay === true || isHalfDay === "true",
            halfDaySession: (isHalfDay === true || isHalfDay === "true") ? halfDaySession : null,
            // Meaningless for a system-default holiday (already unconditional platform-wide).
            isMandatory: !isSystem && (isMandatory === true || isMandatory === "true"),
        });

        const populatedHoliday = await Holiday.findById(holiday._id)
            .populate('organizationID', 'name')
            .populate('calendarID', 'name isDefault');

        logAction(req, "CREATE", "Holiday", holiday._id, "Holiday", null, holiday.toObject(), `New Holiday Created: ${holiday.name}`);

        return res.status(201).json({ success: true, message: "Holiday created successfully", data: populatedHoliday });

    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Get all holidays
export const HandleGetAllHolidays = async (req, res) => {
    try {
        const { organizationID, year, month, calendarID } = req.query;

        // orgIDsToQuery === null means "no org filter" — only ever true for Admin with
        // no explicit org picked (Admin is cross-tenant by design). Every org-scoped
        // caller (HR/Owner/Manager/Employee) gets a real array here, even when the
        // frontend's "All Organizations" choice sends no organizationID param at all —
        // an empty query used to fall through to `Holiday.find({})`, returning every
        // tenant's holidays to whoever picked "All". See docs/ORG_SCOPE.md §7 rule 5 /
        // "Admin has no req.ORGID" — this was that trap in reverse: a handler that
        // assumed "no filter" only ever happens for Admin.
        let orgIDsToQuery = null;

        if (organizationID) {
            // Explicit org must be inside the caller's own scope — a filter narrows,
            // it never widens (matches resolveListOrgIds' contract elsewhere).
            if (!(await guardOrgScope(req, res, organizationID))) return;
            const ancestorOrgIDs = await fetchAncestorOrganizationIds(organizationID);
            orgIDsToQuery = [organizationID, ...ancestorOrgIDs];
        } else if (req.ORGID || (Array.isArray(req.scopeOrganizationIDs) && req.scopeOrganizationIDs.length)) {
            // "All Organizations" from an org-scoped caller = every org THEY can act on,
            // not every org in the database. Ancestors are unioned in too, per org — a
            // holiday belongs to its own org plus everything below it (group-level
            // holidays cascade to children), so a child-org caller must still see the
            // parent's holidays even though resolveScopedOrgIds only walks downward.
            const scoped = [...(await resolveScopedOrgIds(req))];
            const ancestorLists = await Promise.all(scoped.map(id => fetchAncestorOrganizationIds(id)));
            orgIDsToQuery = [...new Set([...scoped, ...ancestorLists.flat().map(String)])];
        }

        let query = {};
        if (orgIDsToQuery !== null) {
            query = {
                $or: [
                    { organizationID: { $in: orgIDsToQuery } },
                    { isSystemDefault: true }
                ]
            };
        }

        // Filter by year and/or month if provided
        if (year || month) {
            const dateFilter = {};
            if (year && month) {
                dateFilter.$gte = new Date(year, month - 1, 1);
                dateFilter.$lte = new Date(year, month, 0, 23, 59, 59, 999);
            } else if (year) {
                dateFilter.$gte = new Date(year, 0, 1);
                dateFilter.$lte = new Date(year, 11, 31, 23, 59, 59, 999);
            }

            if (query.$or) {
                // Combine with existing $or query
                query = {
                    $and: [
                        { $or: query.$or },
                        { date: dateFilter }
                    ]
                };
            } else {
                query.date = dateFilter;
            }
        }

        // Narrow to one calendar — the "Manage Calendar" screen's holiday tab.
        if (calendarID && mongoose.isValidObjectId(calendarID)) {
            query = query.$and
                ? { $and: [...query.$and, { calendarID }] }
                : Object.keys(query).length ? { $and: [query, { calendarID }] } : { calendarID };
        }

        const holidays = await Holiday.find(query)
            .populate('organizationID', 'name')
            .populate('calendarID', 'name isDefault')
            .sort({ date: 1 });

        return res.status(200).json({ success: true, message: "Holidays retrieved successfully", data: holidays });

    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Get single holiday
export const HandleGetHoliday = async (req, res) => {
    try {
        const { holidayID } = req.params;

        const holiday = await Holiday.findById(holidayID)
            .populate('organizationID', 'name')
            .populate('calendarID', 'name isDefault');

        if (!holiday) {
            return res.status(404).json({ success: false, message: "Holiday not found" });
        }

        if (!holiday.isSystemDefault) {
            const holidayOrgID = holiday.organizationID?._id || holiday.organizationID;
            // In scope either DOWNWARD (guardOrgScope: own tree ∪ grant) or UPWARD (an
            // ancestor's holiday cascades down to this caller's own org) — a holiday is
            // the one resource that legitimately needs both directions.
            const inDescendantScope = await isOrgInScope(req, holidayOrgID);
            const ancestorOrgIDs = req.ORGID ? await fetchAncestorOrganizationIds(req.ORGID) : [];
            const inAncestorScope = ancestorOrgIDs.some(id => id.toString() === holidayOrgID?.toString());
            if (!inDescendantScope && !inAncestorScope) {
                return res.status(403).json({ success: false, message: "You are not authorized to view a holiday outside your organization." });
            }
        }

        return res.status(200).json({ success: true, message: "Holiday found", data: holiday });

    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Update holiday
export const HandleUpdateHoliday = async (req, res) => {
    try {
        const { holidayID } = req.params;
        const { name, date, endDate, isOptional, description, calendarID, isRestricted, isHalfDay, halfDaySession, isMandatory } = req.body;

        const query = { _id: holidayID };
        if (req.ORGID) {
            query.organizationID = req.ORGID;
        }

        const oldHoliday = await Holiday.findById(holidayID);
        if (!oldHoliday) {
            return res.status(404).json({ success: false, message: "Holiday not found" });
        }

        const effectiveDate = date ? new Date(date) : oldHoliday.date;
        const effectiveEndDate = endDate !== undefined ? (endDate ? new Date(endDate) : null) : oldHoliday.endDate;
        if (effectiveEndDate && effectiveEndDate < effectiveDate) {
            return res.status(400).json({ success: false, message: "End date cannot be before start date" });
        }

        const effectiveHalfDay = isHalfDay !== undefined ? (isHalfDay === true || isHalfDay === "true") : oldHoliday.isHalfDay;
        if (effectiveHalfDay && effectiveEndDate && effectiveEndDate.getTime() !== effectiveDate.getTime()) {
            return res.status(400).json({ success: false, message: "A half-day holiday cannot span multiple days" });
        }
        const effectiveSession = halfDaySession !== undefined ? halfDaySession : oldHoliday.halfDaySession;
        if (effectiveHalfDay && !HOLIDAY_HALF_DAY_SESSIONS.includes(effectiveSession)) {
            return res.status(400).json({ success: false, message: `Half-day holidays need a session: ${HOLIDAY_HALF_DAY_SESSIONS.join(" or ")}` });
        }

        const updateData = {};
        if (name) updateData.name = name;
        if (date) updateData.date = new Date(date);
        if (endDate !== undefined) updateData.endDate = endDate ? new Date(endDate) : null;
        if (isOptional !== undefined) updateData.isOptional = isOptional;
        if (description !== undefined) updateData.description = description;
        if (isRestricted !== undefined) updateData.isRestricted = isRestricted === true || isRestricted === "true";
        // Meaningless for a system-default holiday (already unconditional platform-wide).
        if (isMandatory !== undefined && !oldHoliday.isSystemDefault) updateData.isMandatory = isMandatory === true || isMandatory === "true";
        if (isHalfDay !== undefined) {
            updateData.isHalfDay = effectiveHalfDay;
            updateData.halfDaySession = effectiveHalfDay ? effectiveSession : null;
        } else if (halfDaySession !== undefined && oldHoliday.isHalfDay) {
            updateData.halfDaySession = halfDaySession;
        }
        // A system-default holiday has no org, and therefore no calendar to move it to.
        if (calendarID !== undefined && !oldHoliday.isSystemDefault) {
            const targetOrgID = (req.ORGID || oldHoliday.organizationID)?.toString();
            const { error, calendarID: resolved } = calendarID
                ? await resolveCalendarForWrite(targetOrgID, calendarID)
                : { calendarID: null };
            if (error) return res.status(400).json({ success: false, message: error });
            updateData.calendarID = resolved;
        }

        const holiday = await Holiday.findOneAndUpdate(query, updateData, { new: true })
            .populate('organizationID', 'name')
            .populate('calendarID', 'name isDefault');

        if (!holiday) {
            return res.status(404).json({ success: false, message: "Holiday not found" });
        }

        logAction(req, "UPDATE", "Holiday", holiday._id, "Holiday", oldHoliday.toObject(), holiday.toObject(), `Holiday Updated: ${holiday.name}`);

        return res.status(200).json({ success: true, message: "Holiday updated successfully", data: holiday });

    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Delete holiday
export const HandleDeleteHoliday = async (req, res) => {
    try {
        const { holidayID } = req.params;

        const query = { _id: holidayID };
        if (req.ORGID) {
            query.organizationID = req.ORGID;
        }

        const holiday = await Holiday.findOneAndDelete(query);

        if (!holiday) {
            return res.status(404).json({ success: false, message: "Holiday not found" });
        }

        logAction(req, "DELETE", "Holiday", holidayID, "Holiday", holiday.toObject(), null, `Holiday Deleted: ${holiday.name}`);

        return res.status(200).json({ success: true, message: "Holiday deleted successfully" });

    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};
