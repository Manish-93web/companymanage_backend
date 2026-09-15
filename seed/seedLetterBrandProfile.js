import { DocumentBrandProfile } from "../models/DocumentBrandProfile.model.js"

/**
 * seedLetterBrandProfile.js — the one system LETTERHEAD.
 *
 * Extracted from seedLetterTypes.js when the shipped letter-type catalog was removed
 * (see scripts/deleteSystemLetterTypes.js). The letterhead is a SEPARATE layer from the
 * letter types: it is what every letter prints on, it is in active use, and companies have
 * cloned and customised it. Deleting the catalog must not take it with them.
 *
 * Without a brand profile every letter renders with `letterhead_mode: 'none'` — no logo,
 * no address block, no footer — until each org hand-builds one, which is not a reasonable
 * out-of-the-box state.
 *
 * Structural only: it names no company and hardcodes no business data. It reads the org's
 * own `brandLogo` (which itself inherits child→parent) and the org's address fields at
 * render time, so this single shared row produces a DIFFERENT letterhead for every tenant.
 * Any org wanting more can clone and edit it.
 *
 * Idempotent — keyed by {organizationID: null, name}. Never overwrites an existing row: it
 * is editable by a Digital BrandAI super-admin, and a boot-time `$set` would revert those edits on
 * every deploy.
 */
export const seedLetterBrandProfile = async () => {
    const NAME = 'Default Letterhead'
    try {
        const existing = await DocumentBrandProfile.findOne({ organizationID: null, name: NAME }).select('_id').lean()
        if (existing) return 0
        await DocumentBrandProfile.create({
            name: NAME,
            description: 'System default. Renders the organisation\'s own logo and address — clone to customise.',
            organizationID: null,
            isSystemDefault: true,
            isDefault: false,   // orgs opt in via letterConfig.defaultBrandProfileId
            header: { mode: 'logo', logoSource: 'brandLogo', alignment: 'left', heightMm: 18, showRule: true },
            footer: { mode: 'none', showPageNumbers: true },
            addressBlock: { useOrgAddress: true, showPhone: true, showEmail: true, showWebsite: true },
            active: true,
        })
        console.log('[Seed] System letterhead created')
        return 1
    } catch (e) {
        if (e?.code !== 11000) console.error('[Seed] System brand profile failed:', e.message)
        return 0
    }
}

export default seedLetterBrandProfile
