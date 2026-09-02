import { ShiftRosterPublication } from "../models/ShiftRosterPublication.model.js";
import { EmployeeShift } from "../models/EmployeeShift.model.js";
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js";
import { logAction } from "../utils/logger.js";
import NotificationService from "../utils/NotificationService.js";

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const resolveActor = (req) => ({
    actorId: req.HRid || req.AdminId || req.userId,
    actorType: req.Role === "Admin" ? "Admin" : (req.Role === "Manager" ? "Manager" : "HumanResources"),
});

const assertOrgInScope = async (req, orgID) => {
    if (req.Role === "Admin") return true;
    const allowed = [...(await resolveScopedOrgIds(req))];
    return allowed.includes(orgID.toString());
};

// Every employee with an active shift assignment overlapping this (org, year, month) —
// the audience for "your roster is out."
const notifyRosterPublished = async (orgID, year, month) => {
    try {
        const monthStart = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
        const monthEnd = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));

        const employeeIDs = await EmployeeShift.distinct('employeeID', {
            organizationID: orgID,
            isActive: true,
            effectiveFrom: { $lte: monthEnd },
            $or: [{ effectiveTo: null }, { effectiveTo: { $gte: monthStart } }]
        });
        if (!employeeIDs.length) return;

        await NotificationService.emit({
            type: "shiftRosterPublished",
            orgID,
            title: `Shift roster published — ${MONTH_NAMES[month - 1]} ${year}`,
            body: `Your shift schedule for ${MONTH_NAMES[month - 1]} ${year} is now available.`,
            recipients: employeeIDs.map(id => ({ user: id, userType: "Employee" })),
            link: "/dashboard/shift-schedule",
            relatedModel: "ShiftRosterPublication",
            priority: "normal",
        });
    } catch (e) {
        console.error('[ShiftRosterPublication] notifyRosterPublished error:', e.message);
    }
};

const MAX_STATUS_MONTHS = 12;

// GET /api/v1/shift-roster/status?organizationID=&fromDate=&toDate=
// Status for every calendar month touched by [fromDate, toDate] (capped at
// MAX_STATUS_MONTHS) — lets a calendar view fetch a whole visible range's
// publish/lock state in one call. Absence of a stored document = Draft.
export const HandleGetRosterStatus = async (req, res) => {
    try {
        const { fromDate, toDate } = req.query;
        const orgID = req.query.organizationID || req.ORGID;

        if (!orgID) {
            return res.status(400).json({ success: false, message: "organizationID is required" });
        }
        if (!fromDate || !toDate) {
            return res.status(400).json({ success: false, message: "fromDate and toDate are required" });
        }
        const rangeStart = new Date(fromDate);
        const rangeEnd = new Date(toDate);
        if (isNaN(rangeStart.getTime()) || isNaN(rangeEnd.getTime()) || rangeEnd < rangeStart) {
            return res.status(400).json({ success: false, message: "Invalid date range" });
        }
        if (!(await assertOrgInScope(req, orgID))) {
            return res.status(403).json({ success: false, message: "You don't have permission to view this organization's roster status" });
        }

        const months = [];
        let cursorYear = rangeStart.getUTCFullYear();
        let cursorMonth = rangeStart.getUTCMonth() + 1;
        const endYear = rangeEnd.getUTCFullYear();
        const endMonth = rangeEnd.getUTCMonth() + 1;
        while ((cursorYear < endYear || (cursorYear === endYear && cursorMonth <= endMonth)) && months.length < MAX_STATUS_MONTHS) {
            months.push({ year: cursorYear, month: cursorMonth });
            cursorMonth++;
            if (cursorMonth > 12) { cursorMonth = 1; cursorYear++; }
        }

        const docs = await ShiftRosterPublication.find({
            organizationID: orgID,
            $or: months.map(({ year, month }) => ({ year, month }))
        })
            .populate('publishedBy', 'firstname lastname')
            .populate('lockedBy', 'firstname lastname');
        const docByKey = new Map(docs.map(d => [`${d.year}-${d.month}`, d]));

        const result = months.map(({ year, month }) =>
            docByKey.get(`${year}-${month}`) || { organizationID: orgID, year, month, status: "Draft" }
        );

        return res.status(200).json({
            success: true,
            message: "Roster status retrieved successfully",
            data: result
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || "Failed to fetch roster status" });
    }
};

// Single action endpoint — one API for every state transition, distinguished by
// `action`, never a separate route per action. State machine:
//   Draft --publish--> Published --lock--> Locked --unlock--> Published --unpublish--> Draft
// (Published --unpublish--> Draft directly is also allowed; Locked must unlock first.)
export const HandleUpdateRosterStatus = async (req, res) => {
    try {
        const { year, month, action } = req.body;
        const orgID = req.body.organizationID || req.ORGID;
        const validActions = ['publish', 'lock', 'unlock', 'unpublish'];

        if (!orgID || !year || !month || !action) {
            return res.status(400).json({ success: false, message: "organizationID, year, month and action are required" });
        }
        if (!validActions.includes(action)) {
            return res.status(400).json({ success: false, message: `Invalid action. Must be one of: ${validActions.join(", ")}` });
        }
        if (!(await assertOrgInScope(req, orgID))) {
            return res.status(403).json({ success: false, message: "You don't have permission to manage this organization's roster" });
        }

        const yearNum = parseInt(year);
        const monthNum = parseInt(month);
        const { actorId, actorType } = resolveActor(req);
        const existing = await ShiftRosterPublication.findOne({ organizationID: orgID, year: yearNum, month: monthNum });
        const currentStatus = existing?.status || "Draft";

        let result;

        if (action === 'publish') {
            if (currentStatus === 'Locked') {
                return res.status(400).json({ success: false, message: "Roster is locked. Unlock it before re-publishing." });
            }
            result = await ShiftRosterPublication.findOneAndUpdate(
                { organizationID: orgID, year: yearNum, month: monthNum },
                { $set: { status: 'Published', publishedBy: actorId, publishedByType: actorType, publishedAt: new Date() } },
                { upsert: true, new: true }
            );
            await notifyRosterPublished(orgID, yearNum, monthNum);

        } else if (action === 'lock') {
            if (currentStatus !== 'Published') {
                return res.status(400).json({ success: false, message: "Publish the roster before locking it." });
            }
            result = await ShiftRosterPublication.findOneAndUpdate(
                { organizationID: orgID, year: yearNum, month: monthNum },
                { $set: { status: 'Locked', lockedBy: actorId, lockedByType: actorType, lockedAt: new Date() } },
                { new: true }
            );

        } else if (action === 'unlock') {
            if (currentStatus !== 'Locked') {
                return res.status(400).json({ success: false, message: "Roster is not locked." });
            }
            result = await ShiftRosterPublication.findOneAndUpdate(
                { organizationID: orgID, year: yearNum, month: monthNum },
                { $set: { status: 'Published' } },
                { new: true }
            );

        } else if (action === 'unpublish') {
            if (currentStatus === 'Locked') {
                return res.status(400).json({ success: false, message: "Unlock the roster before unpublishing it." });
            }
            if (currentStatus === 'Draft') {
                return res.status(400).json({ success: false, message: "Roster is already a draft." });
            }
            await ShiftRosterPublication.deleteOne({ organizationID: orgID, year: yearNum, month: monthNum });
            result = { organizationID: orgID, year: yearNum, month: monthNum, status: "Draft" };
        }

        logAction(req, "UPDATE", "ShiftRosterPublication", existing?._id || null, "ShiftRosterPublication",
            { status: currentStatus }, { status: result.status, action },
            `Shift roster for ${MONTH_NAMES[monthNum - 1]} ${yearNum} — ${action} (org ${orgID})`);

        const ACTION_PAST_TENSE = { publish: "published", lock: "locked", unlock: "unlocked", unpublish: "unpublished" };
        return res.status(200).json({
            success: true,
            message: `Roster ${ACTION_PAST_TENSE[action]} successfully`,
            data: result
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || "Failed to update roster status" });
    }
};
