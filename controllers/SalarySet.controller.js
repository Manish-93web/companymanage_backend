import mongoose from "mongoose"
import { SalarySet } from "../models/SalarySet.model.js"
import { Salary } from "../models/Salary.model.js"
import { Employee } from "../models/Employee.model.js"
import { Organization } from "../models/Organization.model.js"
import { StatutoryConfig } from "../models/StatutoryConfig.model.js"
import { logAction } from "../utils/logger.js"
import { guardOrgScope } from "../utils/orgScopeGuard.js"
import { fetchAncestorOrganizationIds, fetchDescendantOrganizationIds } from "../utils/hierarchy.js"
import { SALARY_SET_BASE_TYPES } from "../config/enums.js"
import { buildSalarySetsWorkbook } from "../utils/salarySetsExportExcel.js"

const uniqueIds = (ids) => [...new Set(ids.filter(Boolean).map(String))]

/**
 * Orgs whose components a non-Admin caller may CREATE / EDIT / DELETE: their own org and
 * everything below it. Deliberately excludes ancestors — a child company must not be able
 * to rewrite the group's shared "Basic Pay", which every sibling inherits. Mirrors the
 * read/write split in Admin.controller.js (`isOrgInWriteScope`).
 */
const salarySetWriteScopeIds = async (orgID) =>
    uniqueIds([orgID, ...(await fetchDescendantOrganizationIds(orgID))])

// Case/whitespace-insensitive exact-name lookup so "Basic Pay" and "BASIC PAY"
// are treated as the same Salary Set (prevents silent duplicate components).
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const nameExistsQuery = (name, organizationID) => ({
    name: { $regex: `^${escapeRegex(name.trim().replace(/\s+/g, ' '))}$`, $options: 'i' },
    organizationID,
});
const normalizeSetName = (name) => (name || '').trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Resolve the applicable Salary Sets for an org, one doc per (case/whitespace-insensitive)
 * name — same precedence rule used for LeaveType resolution across the org hierarchy:
 * exact-org match > nearest-ancestor match > system-default. Without this, an org's own
 * "BASIC PAY" override and the global system-default "Basic Pay" both come back as
 * separate rows, so salary create/edit ends up attaching BOTH to the employee (one at 0,
 * since the shadowed system-default row is never filled in) instead of shadowing it.
 */
const resolveActiveSalarySets = async (orgID) => {
    const ancestorOrgIDs = [orgID];
    let currentOrg = await Organization.findById(orgID);
    while (currentOrg && currentOrg.parentOrganization) {
        ancestorOrgIDs.push(currentOrg.parentOrganization);
        currentOrg = await Organization.findById(currentOrg.parentOrganization);
    }

    const candidates = await SalarySet.find({
        isActive: true,
        $or: [{ organizationID: { $in: ancestorOrgIDs } }, { isSystemDefault: true }],
    });

    const rankOf = (doc) => {
        if (doc.isSystemDefault) return ancestorOrgIDs.length;
        const idx = ancestorOrgIDs.findIndex(id => String(id) === String(doc.organizationID));
        return idx === -1 ? ancestorOrgIDs.length : idx; // 0 = exact org (best), higher = further ancestor
    };

    const byName = new Map();
    for (const doc of candidates) {
        const key = normalizeSetName(doc.name);
        const existing = byName.get(key);
        if (!existing || rankOf(doc) < rankOf(existing)) byName.set(key, doc);
    }
    return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
};

// ── Statutory conflict detection ─────────────────────────────────────────────
// Keywords that indicate a SalarySet is trying to duplicate a statutory deduction.
const STATUTORY_KEYWORDS = {
    PF:  ['pf', 'epf', 'provident fund', 'employee provident'],
    ESI: ['esi', 'esic', "employees' state", 'employees state insurance'],
    PT:  ['pt', 'professional tax'],
};

/**
 * Returns { component, label } if the SalarySet name + calcType conflicts with
 * an already-enabled statutory component, or null if no conflict.
 */
const detectStatutoryConflict = async (name, calcType, orgID) => {
    if (!orgID) return null;
    if (calcType !== 'Formula' && calcType !== 'Percentage') return null;

    const config = await StatutoryConfig.findOne({ organizationID: orgID }).lean();
    if (!config) return null;

    const lower = name.trim().toLowerCase();
    if (config.pfEnabled  && STATUTORY_KEYWORDS.PF.some(k  => lower.includes(k)))
        return { component: 'PF',  label: 'Provident Fund (PF)' };
    if (config.esiEnabled && STATUTORY_KEYWORDS.ESI.some(k => lower.includes(k)))
        return { component: 'ESI', label: 'Employee State Insurance (ESI)' };
    if (config.ptEnabled  && STATUTORY_KEYWORDS.PT.some(k  => lower.includes(k)))
        return { component: 'PT',  label: 'Professional Tax (PT)' };

    return null;
};

/**
 * Is this Salary Set part of any ACTIVE employee's CURRENT salary structure?
 *
 * Two things the previous version got wrong, both of which made components look undeletable
 * when they were not:
 *
 *  1. IT MATCHED ANY SALARY RECORD EVER WRITTEN. Its own comment claimed it checked the
 *     latest record per employee; the query did not. A component used once and replaced a
 *     year ago blocked deletion for good, and the refusal named employees who had long since
 *     stopped using it. Now the latest record per employee is resolved first, and only that
 *     one counts — replacing a component genuinely frees it.
 *
 *  2. IT WAS NOT ORG-SCOPED. `Employee.find({ status: 'Active' })` spans every organization,
 *     and in a shared/pooled tenant database that means every TENANT. So the refusal message
 *     could list up to five employees belonging to a different company entirely. The scan is
 *     now limited to the component's own organization and its descendants — which is exactly
 *     the set of employees who can reference it — and a system default (no organizationID),
 *     usable everywhere, still has to look everywhere but reports a count without names.
 *
 *  3. IT COUNTED LINES WORTH ₹0. "In use" has to mean "this component pays or deducts
 *     something", because that is the only thing inactivating can break: payroll resolves
 *     configs with `isActive: true` (SalaryCalculation.controller.js), so an inactive set
 *     simply stops producing a breakdown row. For a line already worth ₹0 that is a no-op,
 *     yet a roster of ₹0 lines — which Bulk Onboard used to write for every component with
 *     no defaultValue — made the component permanently un-inactivatable, and the refusal
 *     named 50 employees who were being paid exactly nothing through it. A line counts now
 *     only if its `value` OR its `amount` is non-zero: `value` alone catches a Percentage
 *     line whose rupees haven't been recomputed yet, so the test errs toward refusing.
 */
const checkSalarySetUsage = async (salarySetId) => {
    const set = await SalarySet.findById(salarySetId).select('organizationID isSystemDefault').lean();
    const scopedOrgIds = set?.organizationID
        ? uniqueIds([set.organizationID, ...(await fetchDescendantOrganizationIds(set.organizationID))])
        : null;

    const salaryQuery = { 'salarySets.set': salarySetId };
    if (scopedOrgIds) salaryQuery.organizationID = { $in: scopedOrgIds };

    // Everyone who has EVER had this component — the candidate pool, not the answer.
    const everUsed = await Salary.find(salaryQuery).select('employee').lean();
    if (!everUsed.length) return { inUse: false };

    const candidateIds = [...new Set(everUsed.map(s => String(s.employee)))]
        .map(id => new mongoose.Types.ObjectId(id));

    const activeEmployees = await Employee.find({ _id: { $in: candidateIds }, status: 'Active' })
        .select('_id firstname lastname empCode organizationID').lean();
    if (!activeEmployees.length) return { inUse: false };

    // The CURRENT structure for each of them: newest salary record per employee, one query.
    const latestPerEmployee = await Salary.aggregate([
        { $match: { employee: { $in: activeEmployees.map(e => e._id) } } },
        { $sort: { employee: 1, createdAt: -1 } },
        { $group: { _id: '$employee', salarySets: { $first: '$salarySets' } } },
    ]);

    const carriesMoney = (l) => (Number(l.value) || 0) !== 0 || (Number(l.amount) || 0) !== 0;
    const stillUsing = new Set(
        latestPerEmployee
            .filter(row => (row.salarySets || []).some(l => String(l.set) === String(salarySetId) && carriesMoney(l)))
            .map(row => String(row._id))
    );

    const inUseEmployees = activeEmployees.filter(e => stillUsing.has(String(e._id)));
    if (!inUseEmployees.length) return { inUse: false };

    return {
        inUse: true,
        totalCount: inUseEmployees.length,
        // Names only for a component owned by a single org tree. A system default is shared
        // across every tenant in a pooled database, so naming its users would disclose one
        // customer's staff to another; the count alone is enough to explain the refusal.
        employeeNames: scopedOrgIds
            ? inUseEmployees.slice(0, 5).map(e => `${e.firstname} ${e.lastname || ""} (${e.empCode})`.replace(/\s+/g, ' ').trim())
            : [],
    };
};

export const HandleCreateSalarySet = async (req, res) => {
    try {
        const {
            name, type, calcType, description, isActive, organizationID, isSystemDefault, formulaConfig, baseComponents, defaultValue,
            category, taxability, taxSection, taxExemptionLimit, baseType, isBalancingComponent, subtractStatutory, excludeFromHike,
            includeInPFBase, includeInESIBase, includeInGratuityBase, includeInBonusBase
        } = req.body
        if (!name) return res.status(400).json({ success: false, message: "Salary Set Name is required" })
        if (!type) return res.status(400).json({ success: false, message: "Salary Set Type is required" })
        if (!calcType) return res.status(400).json({ success: false, message: "Calculation Type is required" })

        // Determine organization context
        const isAdmin = req.Role === "Admin";
        const isSystem = (req.body.isSystemDefault === true || req.body.isSystemDefault === "true") && isAdmin;
        
        // Normalize organizationID: treat empty string or "null" as null
        let rawOrgID = isAdmin ? organizationID : req.ORGID;
        if (!isAdmin && organizationID && String(organizationID) !== String(req.ORGID)) {
            // A group-level login creates components ON a child company (that's where they
            // belong once employees sit on the children). Anything outside own-org+descendants
            // is refused rather than silently redirected to req.ORGID.
            const writeScope = await salarySetWriteScopeIds(req.ORGID);
            if (!writeScope.includes(String(organizationID))) {
                return res.status(403).json({ success: false, message: "You cannot create a salary set for this organization" })
            }
            rawOrgID = organizationID;
        }
        const normalizedOrgID = (rawOrgID === "" || rawOrgID === "null") ? null : rawOrgID;

        let targetOrgID = isSystem ? null : normalizedOrgID;

        const exists = await SalarySet.findOne(nameExistsQuery(name, targetOrgID))
        if (exists) return res.status(400).json({ success: false, message: `Salary set "${exists.name}" already exists` })

        // Conflict guard: block formula/percentage sets that duplicate an enabled statutory deduction
        const conflict = await detectStatutoryConflict(name, calcType, targetOrgID);
        if (conflict) {
            return res.status(400).json({
                success: false,
                type: 'StatutoryConflict',
                component: conflict.component,
                message: `Statutory Config is already enabled for ${conflict.label}. Disable it in Statutory Config before creating a manual ${conflict.label} salary set to avoid double deduction.`,
            });
        }

        const created = await SalarySet.create({
            name: name.trim(),
            type: type || "Earning",
            calcType: calcType || "Flat",
            description: description || "",
            isActive: typeof isActive === 'boolean' ? isActive : true,
            organizationID: targetOrgID,
            isSystemDefault: isSystem,
            formulaConfig: formulaConfig || undefined,
            baseComponents: baseComponents || [],
            // Meaningful for Percentage AND Formula — both take their amount from a base, and
            // a Formula priced off the Total Salary is what makes a balancing allowance
            // ("the CTC minus Basic, HRA and employer PF/ESI") expressible at all. Forced back
            // to the default on Flat, so a component retyped Percentage→Flat→Percentage cannot
            // resurface with a stale '% of Total Salary' setting nobody chose.
            baseType: ((calcType === 'Percentage' || calcType === 'Formula') && SALARY_SET_BASE_TYPES.includes(baseType))
                ? baseType : 'Components',
            // Only a Formula subtracts from a base, so the flags are refused anywhere else
            // rather than stored and silently ignored by the engine.
            subtractStatutory: calcType === 'Formula' ? {
                employerPF:  subtractStatutory?.employerPF === true || subtractStatutory?.employerPF === "true",
                employerESI: subtractStatutory?.employerESI === true || subtractStatutory?.employerESI === "true",
            } : { employerPF: false, employerESI: false },
            // Held at its current amount by a revision. Earnings only — a deduction has no
            // part in a hike, so the flag is refused there rather than silently ignored.
            excludeFromHike: type === 'Earning'
                ? (excludeFromHike === true || excludeFromHike === "true") : false,
            // Only a Flat Earning can absorb the CTC remainder, so the flag is refused
            // anywhere else rather than stored and silently ignored by the solve.
            isBalancingComponent: (type === 'Earning' && calcType === 'Flat')
                ? (isBalancingComponent === true || isBalancingComponent === "true") : false,
            defaultValue: defaultValue !== undefined ? defaultValue : null,
            category: category || "Other",
            taxability: taxability || "Taxable",
            taxSection: taxSection || "",
            taxExemptionLimit: taxExemptionLimit !== undefined && taxExemptionLimit !== "" ? taxExemptionLimit : null,
            includeInPFBase: includeInPFBase === true || includeInPFBase === "true",
            includeInESIBase: includeInESIBase === true || includeInESIBase === "true",
            includeInGratuityBase: includeInGratuityBase === true || includeInGratuityBase === "true",
            includeInBonusBase: includeInBonusBase === true || includeInBonusBase === "true",
        })

        logAction(req, "CREATE", "Salary", created._id, "SalarySet", {}, created.toObject(), `Salary set "${name}" created`)
        return res.status(200).json({ success: true, message: "Salary set created", data: created })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * Shared by HandleAllSalarySets (the on-screen list) and HandleExportSalarySets (the
 * server-side file) — same org-scope query for both, so the export can never show a
 * different set of components than the list it's exporting from
 * (Docs/EXCEL_EXPORT_HOW_IT_WORKS.md §3).
 */
const buildSalarySetListQuery = async (req) => {
    if (req.Role === "Admin") {
        return req.query.organizationID ? { organizationID: req.query.organizationID } : {}
    }
    if (req.query.type === 'system') {
        return { isSystemDefault: true }
    }
    // Standard User (HR/Employee)
    const currentOrgID = req.ORGID
    const scopeIDs = uniqueIds([currentOrgID, ...(await fetchAncestorOrganizationIds(currentOrgID))])

    // A group-level login (Owner/HR pinned to the parent company) manages the child
    // companies' components, and those live BELOW it — ancestors-only returns an empty
    // list. Opt-in via ?includeDescendants=true so the pickers that ask "what may THIS
    // org use" keep the narrower inherit-downwards rule.
    if (req.query.includeDescendants === 'true') {
        scopeIDs.push(...(await fetchDescendantOrganizationIds(currentOrgID)))
    }

    return { organizationID: { $in: uniqueIds(scopeIDs) } }
}

export const HandleAllSalarySets = async (req, res) => {
    try {
        const query = await buildSalarySetListQuery(req)
        const sets = await SalarySet.find(query).populate("organizationID", "name").sort({ createdAt: -1 })
        return res.status(200).json({ success: true, data: sets })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Server-side Salary Sets export (Docs/EXCEL_EXPORT_HOW_IT_WORKS.md) — the same org-scoped
// query HandleAllSalarySets uses (§3), so the download can never disagree with what the page
// shows. Gated by PAYROLL_EXPORT — the same permission key the frontend's own export button
// PermissionGate checks — rather than by role.
export const HandleExportSalarySets = async (req, res) => {
    try {
        const query = await buildSalarySetListQuery(req)
        let sets = await SalarySet.find(query).populate("organizationID", "name").sort({ createdAt: -1 })

        // Narrow to the org actually picked on screen (ancestors ∪ descendants) — the SAME
        // second-pass filter SalarySetsPage.jsx's `salarySetRows` applies client-side on top of
        // its own unfiltered fetch. Applied here rather than folded into
        // buildSalarySetListQuery's Admin branch (an exact-match `organizationID` lookup other
        // callers of that query may already depend on) so this additive export endpoint can't
        // regress anything sharing the query builder.
        const { organizationID } = req.query
        if (organizationID && organizationID !== "all") {
            const allowedOrgIds = new Set(uniqueIds([
                organizationID,
                ...(await fetchAncestorOrganizationIds(organizationID)),
                ...(await fetchDescendantOrganizationIds(organizationID)),
            ]))
            sets = sets.filter(s => allowedOrgIds.has((s.organizationID?._id || s.organizationID || "").toString()))
        }

        if (!sets.length) {
            return res.status(404).json({ success: false, message: "There are no salary sets to export" })
        }

        // Requested org's name wins, looked up directly — a requested org can have zero DIRECT
        // rows (every match belongs to a descendant), which would otherwise fall through to
        // whichever row happens to sort first and put the wrong org's name in the filename.
        // Falls back to the caller's own home org (HR/Owner with no filter), then "All
        // Organizations" (Admin, unfiltered) — same precedence the frontend's own orgName
        // fallback used client-side.
        let orgName = "All Organizations"
        if (organizationID && organizationID !== "all") {
            orgName = (await Organization.findById(organizationID).select("name").lean())?.name || "Organization"
        } else if (req.ORGID && req.ORGID !== "all") {
            orgName = (await Organization.findById(req.ORGID).select("name").lean())?.name || "Organization"
        }

        // A bulk export is a downloadable extraction across many components at once — logged
        // the same shape HandleExportSalaries/HandleExportEmployees use: targetId null + a
        // count in newData, module "Salary" (targetModel "SalarySet" identifies what was
        // exported without needing its own module-enum entry).
        logAction(req, "READ", "Salary", null, "SalarySet",
            { organizationID: (organizationID && organizationID !== 'all') ? organizationID : null },
            { organizationID: (organizationID && organizationID !== 'all') ? organizationID : null, exportedCount: sets.length },
            `Exported Salary Sets — ${orgName} (${sets.length} records)`)

        const workbook = buildSalarySetsWorkbook({ salarySets: sets, orgName })
        const fileName = `Salary_Sets_${orgName.replace(/\s+/g, '_')}_${new Date().toLocaleDateString('en-GB').replace(/\//g, '-')}.xlsx`

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`)
        await workbook.xlsx.write(res)
        return res.end()
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

export const HandleActiveSalarySets = async (req, res) => {
    try {
        const orgID = req.Role === "Admin" ? req.query.organizationID : (req.query.organizationID || req.ORGID)
        if (!orgID) {
            // Admin with no org selected yet — legacy behaviour: just active sets, unresolved.
            const sets = await SalarySet.find({ isActive: true }).sort({ name: 1 })
            return res.status(200).json({ success: true, data: sets })
        }
        const sets = await resolveActiveSalarySets(orgID)
        return res.status(200).json({ success: true, data: sets })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

export const HandleUpdateSalarySet = async (req, res) => {
    try {
        const { id, name, type, calcType, description, isActive, formulaConfig, baseComponents, defaultValue } = req.body
        const query = { _id: id }
        // The set's own org — a group login edits components that sit on a child company, so the
        // duplicate/statutory checks below must run against THAT org, not the caller's.
        let ownerOrgID = req.Role === "Admin" ? (req.body.organizationID ?? null) : req.ORGID
        if (req.Role !== "Admin") {
            const existing = await SalarySet.findById(id).select("organizationID").lean()
            if (!existing) return res.status(404).json({ success: false, message: "Salary set not found" })
            ownerOrgID = existing.organizationID
            query.organizationID = { $in: await salarySetWriteScopeIds(req.ORGID) }
        }

        const updateData = { name, type, calcType, description, isActive }
        if (formulaConfig !== undefined) updateData.formulaConfig = formulaConfig;
        if (baseComponents !== undefined) updateData.baseComponents = baseComponents;
        if (defaultValue !== undefined) updateData.defaultValue = defaultValue;
        // Tax + statutory-base classification. Create already persisted these; update did not,
        // so the dialog's checkboxes silently did nothing on an existing set — a component
        // could never be moved into or out of the PF/ESI/Gratuity/Bonus base after creation.
        const { category, taxability, taxSection, taxExemptionLimit,
            includeInPFBase, includeInESIBase, includeInGratuityBase, includeInBonusBase } = req.body;
        if (category !== undefined)              updateData.category = category;
        if (taxability !== undefined)            updateData.taxability = taxability;
        if (taxSection !== undefined)            updateData.taxSection = taxSection;
        if (taxExemptionLimit !== undefined)     updateData.taxExemptionLimit = taxExemptionLimit === "" ? null : taxExemptionLimit;
        if (includeInPFBase !== undefined)       updateData.includeInPFBase = includeInPFBase === true || includeInPFBase === "true";
        if (includeInESIBase !== undefined)      updateData.includeInESIBase = includeInESIBase === true || includeInESIBase === "true";
        if (includeInGratuityBase !== undefined) updateData.includeInGratuityBase = includeInGratuityBase === true || includeInGratuityBase === "true";
        if (includeInBonusBase !== undefined)    updateData.includeInBonusBase = includeInBonusBase === true || includeInBonusBase === "true";
        // Same rule as create: a '% of Total Salary' setting only survives while the component
        // is still a Percentage. Retyping it to Flat or Formula resets the field rather than
        // leaving a hidden setting that would take effect again on a later retype.
        if (calcType !== undefined && calcType !== 'Percentage' && calcType !== 'Formula') {
            updateData.baseType = 'Components';
        } else if (req.body.baseType !== undefined) {
            updateData.baseType = SALARY_SET_BASE_TYPES.includes(req.body.baseType) ? req.body.baseType : 'Components';
        }
        if (type !== undefined && type !== 'Earning') {
            updateData.excludeFromHike = false;
        } else if (req.body.excludeFromHike !== undefined) {
            updateData.excludeFromHike = req.body.excludeFromHike === true || req.body.excludeFromHike === "true";
        }
        // Same rule: retyping away from Formula clears the statutory subtractions rather than
        // leaving them set on a component that can no longer act on them.
        if (calcType !== undefined && calcType !== 'Formula') {
            updateData.subtractStatutory = { employerPF: false, employerESI: false };
        } else if (req.body.subtractStatutory !== undefined) {
            const ss = req.body.subtractStatutory || {};
            updateData.subtractStatutory = {
                employerPF:  ss.employerPF === true || ss.employerPF === "true",
                employerESI: ss.employerESI === true || ss.employerESI === "true",
            };
        }
        // Same rule: only a Flat Earning can absorb the CTC remainder, so retyping a balancing
        // component to Percentage/Formula (or to a Deduction) clears the flag rather than
        // leaving it set on a component the solve can no longer use as an anchor.
        if ((calcType !== undefined && calcType !== 'Flat') || (type !== undefined && type !== 'Earning')) {
            updateData.isBalancingComponent = false;
        } else if (req.body.isBalancingComponent !== undefined) {
            updateData.isBalancingComponent = req.body.isBalancingComponent === true || req.body.isBalancingComponent === "true";
        }

        // Duplicate guard on rename: block renaming to a name (case/whitespace-insensitive)
        // that collides with another Salary Set in the same org scope.
        if (name) {
            const dup = await SalarySet.findOne({
                ...nameExistsQuery(name, ownerOrgID ?? null),
                _id: { $ne: id },
            });
            if (dup) return res.status(400).json({ success: false, message: `Salary set "${dup.name}" already exists` })
        }

        // Conflict guard on update (only when calcType/name changes)
        if (name && calcType) {
            const conflict = await detectStatutoryConflict(name, calcType, ownerOrgID);
            if (conflict) {
                return res.status(400).json({
                    success: false,
                    type: 'StatutoryConflict',
                    component: conflict.component,
                    message: `Statutory Config is already enabled for ${conflict.label}. Disable it in Statutory Config before creating a manual ${conflict.label} salary set to avoid double deduction.`,
                });
            }
        }

        // Safeguard: Check if inactivation is allowed
        if (isActive === false || isActive === "false") {
            const usage = await checkSalarySetUsage(id);
            if (usage.inUse) {
                return res.status(400).json({
                    success: false,
                    message: `Cannot inactivate Salary Set. It is currently being used by ${usage.totalCount} employee(s) including: ${usage.employeeNames.join(", ")}${usage.totalCount > 5 ? "..." : ""}`
                });
            }
        }

        const updated = await SalarySet.findOneAndUpdate(
            query,
            updateData,
            { new: true }
        )
        if (!updated) return res.status(404).json({ success: false, message: "Salary set not found" })
        logAction(req, "UPDATE", "Salary", id, "SalarySet", {}, updateData, `Salary set updated`)
        return res.status(200).json({ success: true, message: "Salary set updated", data: updated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * PATCH /api/v1/salary-set/statutory-base
 *
 * Bulk-set which of the org's Earning components form the PF and ESI wage bases. Backs the
 * "PF applicable on / ESI applicable on" picker in Statutory Config, which is the one place
 * an HR can see the whole base at a glance instead of opening each component.
 *
 * Writes SalarySet.includeInPFBase / includeInESIBase — the same flags the salary engine
 * reads (utils/statutoryEngine.js computePFBase/computeESIBase), so there is exactly one
 * authority for "what does PF apply on".
 *
 * SYSTEM DEFAULT sets are never touched: they have no organizationID and are shared by every
 * tenant, so flipping one here would silently change another company's payroll. They're
 * reported back in `skipped` so the UI can say why they're read-only.
 */
export const HandleUpdateStatutoryBase = async (req, res) => {
    try {
        const { organizationID, pfBaseSetIds, esiBaseSetIds } = req.body;
        const orgID = req.Role === "Admin" ? organizationID : (organizationID || req.ORGID);
        if (!orgID) return res.status(400).json({ success: false, message: "Organization ID is required" });
        if (!(await guardOrgScope(req, res, orgID))) return;
        if (!Array.isArray(pfBaseSetIds) && !Array.isArray(esiBaseSetIds)) {
            return res.status(400).json({ success: false, message: "pfBaseSetIds or esiBaseSetIds is required" });
        }

        const owned = await SalarySet.find({ organizationID: orgID, isSystemDefault: { $ne: true } })
            .select('_id name type includeInPFBase includeInESIBase').lean();

        const pfWanted  = Array.isArray(pfBaseSetIds)  ? new Set(pfBaseSetIds.map(String))  : null;
        const esiWanted = Array.isArray(esiBaseSetIds) ? new Set(esiBaseSetIds.map(String)) : null;

        const ops = [];
        for (const s of owned) {
            const next = {};
            if (pfWanted)  { const v = pfWanted.has(String(s._id));  if (v !== !!s.includeInPFBase)  next.includeInPFBase  = v; }
            if (esiWanted) { const v = esiWanted.has(String(s._id)); if (v !== !!s.includeInESIBase) next.includeInESIBase = v; }
            if (Object.keys(next).length) ops.push({ updateOne: { filter: { _id: s._id }, update: { $set: next } } });
        }
        if (ops.length) await SalarySet.bulkWrite(ops);

        const ownedIds = new Set(owned.map(s => String(s._id)));
        const requested = [...(pfWanted || []), ...(esiWanted || [])];
        const skipped = await SalarySet.find({
            _id: { $in: requested.filter(id => !ownedIds.has(id)) },
        }).select('name').lean();

        logAction(req, "UPDATE", "Salary", orgID, "SalarySet", {}, { pfBaseSetIds, esiBaseSetIds },
            `PF/ESI wage base components updated (${ops.length} changed)`);

        return res.status(200).json({
            success: true,
            message: ops.length ? `${ops.length} component(s) updated` : "No changes",
            data: { changed: ops.length, skipped: skipped.map(s => s.name) },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const HandleDeleteSalarySet = async (req, res) => {
    try {
        const { id } = req.params;
        const query = { _id: id };
        if (req.Role !== "Admin") {
            query.organizationID = { $in: await salarySetWriteScopeIds(req.ORGID) };
        }

        // Refuse for a reason the caller can act on, before anything is touched. The old
        // message named employees with no hint of what to do about it; deactivating is the
        // answer when a component is still on live salary structures, because it keeps every
        // historic payslip resolvable while removing it from new ones.
        const usage = await checkSalarySetUsage(id);
        if (usage.inUse) {
            const names = usage.employeeNames.length
                ? ` (${usage.employeeNames.join(", ")}${usage.totalCount > usage.employeeNames.length ? ", …" : ""})`
                : "";
            return res.status(400).json({
                success: false,
                inUse: true,
                totalCount: usage.totalCount,
                message: `This component is on the current salary structure of ${usage.totalCount} active employee(s)${names}. `
                    + `Remove it from their salary records first, or mark it Inactive to stop it being used on new ones.`
            });
        }

        const deleted = await SalarySet.findOneAndDelete(query);
        // Not found here means the id exists but sits outside the caller's write scope — a
        // child company trying to delete a component that belongs to the group parent. Saying
        // "not found" sent them looking for a row that is plainly on their screen.
        if (!deleted) {
            const exists = await SalarySet.exists({ _id: id });
            return res.status(exists ? 403 : 404).json({
                success: false,
                message: exists
                    ? "This component belongs to another organization in the group. Only that organization can delete it."
                    : "Salary set not found",
            })
        }
        logAction(req, "DELETE", "Salary", id, "SalarySet", deleted.toObject(), {}, `Salary set "${deleted.name}" deleted`)
        return res.status(200).json({ success: true, message: "Salary set deleted" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}


