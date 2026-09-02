import { Organization } from "../models/Organization.model.js"

/**
 * Generate a short, unique tenant code from an organization name.
 * Takes the first letter of up to the first 4 words (alphanumerics only, uppercased),
 * caps at 8 chars, and appends a numeric suffix until unique against Organization.tenantCode.
 *
 * Shared by Admin org-create (controllers/Admin.controller.js) and dedicated-DB
 * provisioning (utils/tenantProvisioning.js) — single source of truth.
 *
 * @param {String} orgName
 * @returns {Promise<String>} a unique tenant code
 * @throws if orgName has no alphanumeric characters
 */
export const generateTenantCode = async (orgName) => {
    const words = orgName.trim().split(/\s+/)
    const base = words
        .map(w => w.replace(/[^a-zA-Z0-9]/g, '').toUpperCase())
        .filter(Boolean)
        .slice(0, 4)
        .map(w => w.charAt(0))
        .join('')
        .substring(0, 8)

    if (!base) {
        throw new Error('Organization name must contain at least one alphanumeric character to generate a tenant code.')
    }

    let candidate = base
    let suffix = 1
    while (await Organization.findOne({ tenantCode: candidate })) {
        candidate = `${base}${suffix}`
        suffix++
    }
    return candidate
}
