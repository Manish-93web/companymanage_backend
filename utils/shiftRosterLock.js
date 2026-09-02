import { ShiftRosterPublication } from "../models/ShiftRosterPublication.model.js";

// Is (orgID, the calendar month containing `date`) Locked? Used by every single-record
// ShiftSchedule write (create/update/delete) — see Docs/SHIFT_HOW_IT_WORKS.md §10.
export const isRosterLocked = async (organizationID, date) => {
    if (!organizationID) return false;
    const d = new Date(date);
    const doc = await ShiftRosterPublication.findOne({
        organizationID,
        year: d.getUTCFullYear(),
        month: d.getUTCMonth() + 1,
        status: "Locked"
    }).select("_id").lean();
    return !!doc;
};

// Set<"YYYY-M"> of every Locked month for this org overlapping [startDate, endDate].
// Used by the bulk generator (utils/shiftScheduleGenerator.js) to skip locked months
// entirely rather than checking one-by-one for every assignment × day.
export const getLockedMonthSet = async (organizationID, startDate, endDate) => {
    const docs = await ShiftRosterPublication.find({
        organizationID,
        status: "Locked",
        $or: monthRangeOr(startDate, endDate)
    }).select("year month").lean();
    return new Set(docs.map(d => `${d.year}-${d.month}`));
};

// Splits [startDate, endDate] into contiguous calendar-month chunks and marks whether
// each falls in `lockedMonthSet` — building blocks for "regenerate every unlocked month,
// touch nothing in a locked one."
export const splitIntoMonthChunks = (startDate, endDate, lockedMonthSet) => {
    const chunks = [];
    let cursor = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), 1));
    while (cursor <= endDate) {
        const year = cursor.getUTCFullYear();
        const month = cursor.getUTCMonth() + 1;
        const monthStart = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
        const monthEnd = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));

        const chunkStart = monthStart < startDate ? startDate : monthStart;
        const chunkEnd = monthEnd > endDate ? endDate : monthEnd;

        chunks.push({ year, month, start: chunkStart, end: chunkEnd, locked: lockedMonthSet.has(`${year}-${month}`) });

        cursor = new Date(Date.UTC(year, month, 1)); // first day of next month
    }
    return chunks;
};

// Mongo $or clause matching every (year, month) between startDate and endDate inclusive.
const monthRangeOr = (startDate, endDate) => {
    const clauses = [];
    let cursor = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), 1));
    const end = new Date(Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), 1));
    while (cursor <= end) {
        clauses.push({ year: cursor.getUTCFullYear(), month: cursor.getUTCMonth() + 1 });
        cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
    }
    return clauses.length ? clauses : [{ year: -1 }]; // never matches — defensive, range should never be empty
};
