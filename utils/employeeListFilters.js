// Shared query-builder for the employee LIST endpoints.
//
// Both portals list employees through different controllers (Admin.controller
// HandleGetAllEmployees and Employee.controller HandleAllEmployees) but the
// Employees page is one shared UI, so the filters it sends must mean exactly the
// same thing on both sides. Keeping the translation here is what guarantees that
// — a filter added for one portal can never silently behave differently in the other.
//
// Org scoping is deliberately NOT handled here: each controller has its own
// (correct) tenancy rules and this helper must never widen them.
import mongoose from "mongoose";
import { getDepartmentDescendantIds, getDesignationDescendantIds } from "./hierarchyHelpers.js";

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// "a,b" | ["a","b"] → ["a","b"], keeping only valid ObjectIds and dropping "all".
const parseIdList = (raw) => {
    if (!raw) return [];
    const list = Array.isArray(raw) ? raw : String(raw).split(",");
    return list
        .map((v) => String(v).trim())
        .filter((v) => v && v !== "all" && mongoose.Types.ObjectId.isValid(v));
};

// A field filter is a contains-match, anchored nowhere — the user types a fragment
// of a name / email / number and expects it to hit.
const contains = (value) => new RegExp(escapeRegex(String(value).trim()), "i");

/**
 * Applies the shared employee-list filters onto `query` (mutated in place).
 *
 * Supported params — every one of them ANDs with the others, so filling several
 * boxes narrows the list instead of widening it:
 *   name         — matches firstname, lastname, or "firstname lastname"
 *   email        — matches email or personalEmail
 *   contactno    — matches contactnumber or alternateContactNumber
 *   empCode      — matches empCode
 *   departments  — csv/array of department ids (parents roll up into sub-departments)
 *   designations — csv/array of designation ids (same rollup)
 *   department   — legacy single-id form, still honoured
 *   designation  — legacy single-id form
 *
 * `search` (the omnibox) stays with each controller: it owns the top-level $or.
 */
export const applyEmployeeListFilters = async (query, params = {}) => {
    const and = [];

    if (params.name && String(params.name).trim()) {
        const rx = contains(params.name);
        and.push({
            $or: [
                { firstname: rx },
                { lastname: rx },
                {
                    $expr: {
                        $regexMatch: {
                            input: { $concat: [{ $ifNull: ["$firstname", ""] }, " ", { $ifNull: ["$lastname", ""] }] },
                            regex: escapeRegex(String(params.name).trim()),
                            options: "i",
                        },
                    },
                },
            ],
        });
    }

    if (params.email && String(params.email).trim()) {
        const rx = contains(params.email);
        and.push({ $or: [{ email: rx }, { personalEmail: rx }] });
    }

    if (params.contactno && String(params.contactno).trim()) {
        const rx = contains(params.contactno);
        and.push({ $or: [{ contactnumber: rx }, { alternateContactNumber: rx }] });
    }

    if (params.empCode && String(params.empCode).trim()) {
        and.push({ empCode: contains(params.empCode) });
    }

    // Departments / designations: a parent selection must also return everyone in
    // its sub-departments, otherwise filtering by "Engineering" hides every dev.
    const deptIds = parseIdList(params.departments ?? params.department);
    if (deptIds.length) {
        const rolled = (await Promise.all(deptIds.map(getDepartmentDescendantIds))).flat();
        const unique = [...new Set(rolled.map(String))];
        and.push({ department: { $in: unique } });
    }

    const desigIds = parseIdList(params.designations ?? params.designation);
    if (desigIds.length) {
        const rolled = (await Promise.all(desigIds.map(getDesignationDescendantIds))).flat();
        const unique = [...new Set(rolled.map(String))];
        and.push({ designation: { $in: unique } });
    }

    if (and.length) query.$and = [...(query.$and || []), ...and];
    return query;
};
