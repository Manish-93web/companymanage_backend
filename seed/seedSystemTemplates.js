import { Template } from "../models/Template.model.js"
import { SYSTEM_TEMPLATES } from "./templates/systemTemplates.data.js"
import { bustTemplateCache } from "../services/TemplateEngine.service.js"

/**
 * seedSystemTemplates.js
 *
 * Seeds system-default document templates (organizationID: null, isSystemDefault: true,
 * status: published) so every company can select them immediately, or clone + edit their
 * own variant. Idempotent — keyed by {organizationID: null, name}.
 *
 * Template HTML lives in ./templates/systemTemplates.data.js (model-free, unit-testable).
 * Templates are pure presentation: every value comes from VariableResolver, and blocks are
 * gated by per-org payslipConfig flags, so the SAME template renders differently per company.
 * See Docs/PAYSLIP_TEMPLATE_ENGINE_PLAN.md.
 *
 * IMPORTANT — version bump on content change:
 * TemplateEngine caches COMPILED templates keyed by `templateID:version`. If we updated
 * `content` while leaving `version` untouched, a running server would keep serving the
 * previously-compiled (stale) HTML until the 30-min cache TTL expired. So when the shipped
 * content differs from what is stored, we bump `version` and bust the old cache entry.
 */
export const seedSystemTemplates = async () => {
    let created = 0, updated = 0, unchanged = 0

    for (const t of SYSTEM_TEMPLATES) {
        try {
            const existing = await Template.findOne({ organizationID: null, name: t.name })
                .select('content version').lean()

            if (!existing) {
                await Template.create({
                    ...t,
                    organizationID: null,
                    isSystemDefault: true,
                    version: 1,
                })
                created++
                continue
            }

            if (existing.content === t.content) {
                unchanged++
                continue
            }

            const nextVersion = (existing.version || 1) + 1
            await Template.updateOne(
                { _id: existing._id },
                { $set: { ...t, organizationID: null, isSystemDefault: true, version: nextVersion } }
            )
            // Drop the stale compiled entry so the new content renders immediately.
            bustTemplateCache(String(existing._id), existing.version || 1)
            updated++
        } catch (e) {
            // Tolerate the race on concurrent boots — the {organizationID, name} unique index catches it
            if (e?.code !== 11000) {
                console.error(`[Seed] System Template "${t.name}" failed:`, e.message)
            }
        }
    }

    if (created || updated) {
        console.log(`[Seed] System Templates: ${created} created, ${updated} updated (content changed), ${unchanged} unchanged`)
    }
}
