/**
 * caseSla.js — the shared SLA clock for Grievance / Helpdesk / any future case-shaped module.
 * Docs/TIER_C_MODULES_OVERVIEW.md §2.2.
 *
 * Two rules live here and nowhere else:
 *   1. SLA hours come from Lookup.metadata, never a hardcoded map (feedback_no_hardcoding).
 *      resolveSla() only ever reads the category Lookup's own metadata — an org that wants a
 *      different number for a priority edits the Lookup row (metadata.priorityOverrides), it is
 *      never a code constant.
 *   2. The clock stops while an item is in a paused state (e.g. Grievance's
 *      'awaiting_requester'). `pausedMs` on the document is cumulative; every due date this
 *      module derives is shifted forward by it. This is the single most common place an SLA
 *      implementation is silently wrong — see GRIEVANCE_MODULE_PLAN.md §9 verification step 1.
 */

/** How far out an unresolved deadline counts as "coming up soon" for the slaState filter. */
const DUE_SOON_THRESHOLD_HOURS = 24

/**
 * Resolve the respond/resolve hour targets for a case from its category's Lookup metadata.
 *
 * @param {Object} categoryLookup  a Lookup doc/lean object for the case's category
 *   (metadata: { respondByHours, resolveByHours, priorityOverrides?: { [priority]: {...} } })
 * @param {string} [priority]      e.g. 'Critical' — only applied if the category's OWN metadata
 *                                 defines an override for it; never a code-side multiplier.
 * @returns {{ respondByHours: number|null, resolveByHours: number|null, source: string }}
 */
export const resolveSla = (categoryLookup, priority) => {
    const meta = categoryLookup?.metadata || {}
    const override = priority ? meta.priorityOverrides?.[priority] : null
    return {
        respondByHours: override?.respondByHours ?? meta.respondByHours ?? null,
        resolveByHours: override?.resolveByHours ?? meta.resolveByHours ?? null,
        source: override ? 'category-priority-override' : 'category',
    }
}

/**
 * Derive the live SLA state of a case, honouring accumulated pause time.
 *
 * @param {Object} doc  needs: respondDueAt, resolveDueAt, pausedMs, lastPausedAt, status,
 *   firstRespondedAt, resolvedAt
 * @param {Date} [now]
 * @returns {{ respondDueAt: Date|null, resolveDueAt: Date|null, respondBreached: boolean,
 *   resolveBreached: boolean, hoursRemaining: number|null }}
 */
export const computeSlaState = (doc, now = new Date()) => {
    const basePausedMs = doc.pausedMs || 0
    const isCurrentlyPaused = doc.status === 'awaiting_requester'
    const liveExtraPauseMs = isCurrentlyPaused && doc.lastPausedAt
        ? Math.max(0, now.getTime() - new Date(doc.lastPausedAt).getTime())
        : 0
    const effectivePausedMs = basePausedMs + liveExtraPauseMs

    const shift = (dueAt) => dueAt ? new Date(new Date(dueAt).getTime() + effectivePausedMs) : null
    const respondDueAt = shift(doc.respondDueAt)
    const resolveDueAt = shift(doc.resolveDueAt)

    // A breach, once it has already happened, is a fixed historical fact — judged against the
    // moment the response/resolution actually occurred, not against "now" forever after.
    const respondCheckAt = doc.firstRespondedAt ? new Date(doc.firstRespondedAt) : now
    const respondBreached = !!respondDueAt && respondCheckAt > respondDueAt

    const isResolved = ['resolved', 'closed'].includes(doc.status)
    const resolveCheckAt = isResolved && doc.resolvedAt ? new Date(doc.resolvedAt) : now
    const resolveBreached = !!resolveDueAt && resolveCheckAt > resolveDueAt

    const isTerminal = ['resolved', 'closed', 'withdrawn'].includes(doc.status)
    const hoursRemaining = !isTerminal && resolveDueAt
        ? Math.round(((resolveDueAt.getTime() - now.getTime()) / 36e5) * 100) / 100
        : null

    return { respondDueAt, resolveDueAt, respondBreached, resolveBreached, hoursRemaining }
}

/**
 * One of 'on_track' | 'respond_breached' | 'resolve_breached' | 'due_soon' — the `slaState`
 * filter value a case currently matches. Resolve breach takes precedence (worse than a respond
 * breach), and a terminal case is always 'on_track' (a closed case cannot still be "breaching").
 */
export const slaStateLabel = (doc, now = new Date()) => {
    if (['resolved', 'closed', 'withdrawn'].includes(doc.status)) return 'on_track'
    const state = computeSlaState(doc, now)
    if (state.resolveBreached) return 'resolve_breached'
    if (state.respondBreached) return 'respond_breached'
    if (state.hoursRemaining !== null && state.hoursRemaining <= DUE_SOON_THRESHOLD_HOURS) return 'due_soon'
    return 'on_track'
}

/**
 * Resolution time in hours, with paused time excluded — the figure `avgResolutionHours` is
 * built from. Returns null for a case that hasn't resolved yet.
 */
export const resolutionHoursExcludingPause = (doc) => {
    if (!doc.resolvedAt || !doc.createdAt) return null
    const totalMs = new Date(doc.resolvedAt).getTime() - new Date(doc.createdAt).getTime()
    const netMs = Math.max(0, totalMs - (doc.pausedMs || 0))
    return Math.round((netMs / 36e5) * 100) / 100
}

/**
 * The same SLA math as computeSlaState()/slaStateLabel() above, expressed as MongoDB
 * aggregation stages instead of JS — for `GET /list`'s `slaState` filter and `GET /summary`'s
 * breach counts, where the figure must be computed over the WHOLE filtered set inside one
 * `$facet`, never in JS over a single page of `data[]` (feedback_server_side_pagination_always
 * / TIER_C_MODULES_OVERVIEW.md §3.1 rule 3). One implementation, two call sites — a hand-rolled
 * second copy is exactly how an SLA figure quietly drifts from the doc-level one.
 *
 * Adds (and expects the caller to $project away before returning rows): `_effectivePausedMs`,
 * `_effectiveRespondDueAt`, `_effectiveResolveDueAt`, `_respondBreached`, `_resolveBreached`,
 * `_slaState`.
 */
export const buildSlaAggregationStages = () => ([
    {
        $addFields: {
            _effectivePausedMs: {
                $add: [
                    { $ifNull: ["$pausedMs", 0] },
                    {
                        $cond: [
                            { $eq: ["$status", "awaiting_requester"] },
                            { $max: [0, { $subtract: ["$$NOW", { $ifNull: ["$lastPausedAt", "$$NOW"] }] }] },
                            0,
                        ],
                    },
                ],
            },
        },
    },
    {
        $addFields: {
            _effectiveRespondDueAt: {
                $cond: [{ $ifNull: ["$respondDueAt", false] }, { $add: ["$respondDueAt", "$_effectivePausedMs"] }, null],
            },
            _effectiveResolveDueAt: {
                $cond: [{ $ifNull: ["$resolveDueAt", false] }, { $add: ["$resolveDueAt", "$_effectivePausedMs"] }, null],
            },
        },
    },
    {
        $addFields: {
            _respondBreached: {
                $and: [
                    { $toBool: "$_effectiveRespondDueAt" },
                    { $gt: [{ $ifNull: ["$firstRespondedAt", "$$NOW"] }, "$_effectiveRespondDueAt"] },
                ],
            },
            _resolveBreached: {
                $and: [
                    { $toBool: "$_effectiveResolveDueAt" },
                    {
                        $gt: [
                            { $cond: [{ $in: ["$status", ["resolved", "closed"]] }, { $ifNull: ["$resolvedAt", "$$NOW"] }, "$$NOW"] },
                            "$_effectiveResolveDueAt",
                        ],
                    },
                ],
            },
        },
    },
    {
        $addFields: {
            _slaState: {
                $switch: {
                    branches: [
                        { case: { $in: ["$status", ["resolved", "closed", "withdrawn"]] }, then: "on_track" },
                        { case: "$_resolveBreached", then: "resolve_breached" },
                        { case: "$_respondBreached", then: "respond_breached" },
                        {
                            case: {
                                $and: [
                                    { $toBool: "$_effectiveResolveDueAt" },
                                    { $lte: [{ $subtract: ["$_effectiveResolveDueAt", "$$NOW"] }, DUE_SOON_THRESHOLD_HOURS * 3600000] },
                                ],
                            },
                            then: "due_soon",
                        },
                    ],
                    default: "on_track",
                },
            },
        },
    },
])

export { DUE_SOON_THRESHOLD_HOURS }
