import { Lookup } from "../models/Lookup.model.js"
import { logAction } from "../utils/logger.js"
import { Employee } from "../models/Employee.model.js"
import { fetchAncestorOrganizationIds } from "../utils/hierarchy.js"

const slugify = (s) => String(s || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")

const resolveOrgScope = (req) => {
    if (req.Role === "Admin") return req.body?.organizationID || req.query?.organizationID || null
    return req.ORGID || null
}

export const HandleCreateLookup = async (req, res) => {
    try {
        const { domain, label, code, sortOrder, metadata, organizationID: bodyOrgID } = req.body
        if (!domain || !label) {
            return res.status(400).json({ success: false, message: "domain and label are required" })
        }

        const orgID = req.Role === "Admin" ? (bodyOrgID || null) : (req.ORGID || null)
        const finalCode = (code && slugify(code)) || slugify(label)
        if (!finalCode) {
            return res.status(400).json({ success: false, message: "Could not derive a code from the label" })
        }

        const dup = await Lookup.findOne({ domain, organizationID: orgID, code: finalCode })
        if (dup) {
            return res.status(400).json({ success: false, message: "A lookup with this code already exists in this domain" })
        }

        const created = await Lookup.create({
            domain: String(domain).trim(),
            code: finalCode,
            label: String(label).trim(),
            sortOrder: sortOrder || 0,
            metadata: metadata || {},
            organizationID: orgID,
            isSystemSeed: false,
            isActive: true
        })

        logAction(req, "CREATE", "Lookup", created._id, "Lookup", null, created.toObject(), `Lookup added: ${created.domain}/${created.code}`)
        return res.status(201).json({ success: true, message: "Lookup created", data: created, type: "CreateLookup" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleListLookups = async (req, res) => {
    try {
        const { domain, includeInactive } = req.query
        if (!domain) {
            return res.status(400).json({ success: false, message: "domain query param is required" })
        }

        const orgScope = resolveOrgScope(req)
        const query = { domain }

        // Hierarchy-aware visibility: an org sees its OWN lookups + ALL ANCESTOR ORGS' lookups
        // + GLOBAL (organizationID null). Child orgs inherit parent's catalog so a group can
        // standardize reasons/operators once and have all child orgs use them.
        if (req.Role !== "Admin" || orgScope) {
            const visibleOrgIDs = [null]  // global lookups always visible
            if (orgScope) {
                visibleOrgIDs.push(orgScope)
                const ancestors = await fetchAncestorOrganizationIds(orgScope)
                visibleOrgIDs.push(...ancestors)
            }
            query.organizationID = { $in: visibleOrgIDs }
        }
        // Admin without orgScope → no org filter → sees everything (global admin view)

        if (!includeInactive || includeInactive === "false") {
            query.isActive = true
        }

        const items = await Lookup.find(query).sort({ sortOrder: 1, label: 1 })

        // De-dup: if both an own-org override and an ancestor/global have the same code,
        // prefer the most-specific (own org > ancestor > global). Order via sort then filter.
        const ownOrgID = orgScope?.toString?.()
        const ancestorPriority = (lt) => {
            const id = lt.organizationID?.toString?.() || null
            if (id === ownOrgID) return 0
            if (id) return 1   // ancestor
            return 2           // global
        }
        const seen = new Map()
        for (const it of items.sort((a, b) => ancestorPriority(a) - ancestorPriority(b))) {
            if (!seen.has(it.code)) seen.set(it.code, it)
        }
        const deduped = Array.from(seen.values()).sort((a, b) => (a.sortOrder - b.sortOrder) || a.label.localeCompare(b.label))

        return res.status(200).json({ success: true, message: "Lookups retrieved", data: deduped, type: "ListLookups" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleListDomains = async (req, res) => {
    try {
        const orgScope = resolveOrgScope(req)
        const match = req.Role === "Admin"
            ? {}
            : { $or: [{ organizationID: orgScope }, { organizationID: null }] }
        const domains = await Lookup.distinct("domain", match)
        return res.status(200).json({ success: true, message: "Domains retrieved", data: domains.sort(), type: "ListLookupDomains" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleUpdateLookup = async (req, res) => {
    try {
        const { lookupID } = req.params
        const { label, sortOrder, isActive, metadata } = req.body

        const existing = await Lookup.findById(lookupID)
        if (!existing) return res.status(404).json({ success: false, message: "Lookup not found" })

        // Non-Admin can only edit their OWN org's lookups. Globals (organizationID null)
        // are visible to everyone but only writable by Admin.
        if (req.Role !== "Admin") {
            const owner = existing.organizationID?.toString() || null
            if (owner === null) {
                return res.status(403).json({ success: false, message: "Global lookups can only be edited by Admin" })
            }
            if (owner !== req.ORGID?.toString()) {
                return res.status(403).json({ success: false, message: "You cannot edit lookups from another organization" })
            }
        }
        if (existing.isSystemSeed && req.Role !== "Admin") {
            return res.status(403).json({ success: false, message: "System-seed lookups can only be edited by Admin" })
        }

        const before = existing.toObject()
        if (label !== undefined) existing.label = String(label).trim()
        if (sortOrder !== undefined) existing.sortOrder = sortOrder
        if (isActive !== undefined) existing.isActive = !!isActive
        if (metadata !== undefined) existing.metadata = metadata
        await existing.save()

        logAction(req, "UPDATE", "Lookup", existing._id, "Lookup", before, existing.toObject(), `Lookup updated: ${existing.domain}/${existing.code}`)
        return res.status(200).json({ success: true, message: "Lookup updated", data: existing, type: "UpdateLookup" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleDeleteLookup = async (req, res) => {
    try {
        const { lookupID } = req.params
        const existing = await Lookup.findById(lookupID)
        if (!existing) return res.status(404).json({ success: false, message: "Lookup not found" })

        if (req.Role !== "Admin") {
            const owner = existing.organizationID?.toString() || null
            if (owner === null) {
                return res.status(403).json({ success: false, message: "Global lookups can only be deleted by Admin" })
            }
            if (owner !== req.ORGID?.toString()) {
                return res.status(403).json({ success: false, message: "You cannot delete lookups from another organization" })
            }
        }
        if (existing.isSystemSeed) {
            return res.status(400).json({ success: false, message: "System-seed lookups cannot be deleted; deactivate instead" })
        }

        const before = existing.toObject()
        await existing.deleteOne()
        logAction(req, "DELETE", "Lookup", existing._id, "Lookup", before, null, `Lookup deleted: ${existing.domain}/${existing.code}`)
        return res.status(200).json({ success: true, message: "Lookup deleted", type: "DeleteLookup" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// Schema introspection — used by F1 frontend to populate the "anchor field" dropdown
// without hardcoding a list of Date fields.
export const HandleGetEmployeeDateFields = async (req, res) => {
    try {
        const paths = Employee.schema.paths
        const dateFields = []
        for (const key of Object.keys(paths)) {
            const p = paths[key]
            if (p.instance === "Date") {
                dateFields.push({ field: key, label: key })
            }
        }
        return res.status(200).json({ success: true, data: dateFields, type: "EmployeeDateFields" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// Richer schema introspection for the F2 LeavePlanAssignmentRule builder. Returns
// every top-level Employee field that's safe to use as a rule condition, along
// with its TYPE (ref / enum / string / date / number / boolean) so the frontend
// can render the right value picker without hardcoding any field list.
//
// Skipped: passwords, tokens, internal/system flags, and array fields (rule
// engine does scalar comparisons only).
export const HandleGetEmployeeFieldSchema = async (req, res) => {
    try {
        const paths = Employee.schema.paths
        // Allowlist of field names that are useful and safe for rule conditions.
        // Anything not in this list is hidden — keeps the UX focused.
        const ALLOWED = new Set([
            "designation", "jobGrade", "department", "organizationID", "salaryOrganizationID",
            "role", "gender", "maritalStatus", "status",
            "probationStatus", "separationStatus",
            "joiningDate", "confirmationDate", "dateOfBirth", "resignationDate",
            "employmentType", "noticePeriodDays", "probationPeriodDays",
            "nationality", "highestQualification",
        ])
        const result = []
        for (const key of Object.keys(paths)) {
            if (!ALLOWED.has(key)) continue
            const p = paths[key]
            const entry = { field: key, label: key, instance: p.instance }
            // Mongoose returns "ObjectId" (some versions "ObjectID") — accept both.
            const isObjectId = p.instance === "ObjectId" || p.instance === "ObjectID"
            if (isObjectId && p.options?.ref) {
                entry.type = "ref"
                entry.refModel = p.options.ref
            } else if (Array.isArray(p.enumValues) && p.enumValues.length > 0) {
                entry.type = "enum"
                entry.enumValues = p.enumValues
            } else if (p.instance === "Date") {
                entry.type = "date"
            } else if (p.instance === "Number") {
                entry.type = "number"
            } else if (p.instance === "Boolean") {
                entry.type = "boolean"
            } else {
                entry.type = "string"
            }
            result.push(entry)
        }
        return res.status(200).json({ success: true, data: result, type: "EmployeeFieldSchema" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}
