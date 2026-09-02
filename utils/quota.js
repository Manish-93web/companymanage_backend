import { OrgUsage } from "../models/OrgUsage.model.js";
import { resolvePlanForOrg, planQuota, planFeature } from "./planDefaults.js";
import { QUOTA_BY_CHANNEL } from "../config/planRegistry.js";

/** Current calendar month as "YYYY-MM" (the OrgUsage bucket key). */
const currentPeriod = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
};

const incUsage = async (orgId, channel, n) => {
    try {
        await OrgUsage.updateOne(
            { organizationID: orgId, period: currentPeriod() },
            { $inc: { [`usage.${channel}`]: n } },
            { upsert: true }
        );
    } catch { /* best-effort — usage tracking must never break a send */ }
};

/**
 * checkQuota — would sending `n` on `channel` for this org be allowed? Does NOT
 * consume. Returns { ok, reason?, used, limit, remaining, unlimited }.
 *
 * Blocks when (a) the plan disables the channel's feature flag, or (b) the
 * monthly usage + n would exceed the plan's quota. null quota = unlimited = ok.
 */
export const checkQuota = async (orgId, channel, n = 1) => {
    const q = QUOTA_BY_CHANNEL[channel];
    if (!orgId || !q) return { ok: true, unlimited: true };   // unknown channel/org → never block

    const plan = await resolvePlanForOrg(orgId);

    // Feature gate — a plan that doesn't include this channel can't use it at all.
    if (plan && q.featureKey && !planFeature(plan, q.featureKey)) {
        return { ok: false, reason: "feature_disabled", channel, limit: 0, used: 0, remaining: 0 };
    }

    const limit = plan ? planQuota(plan, q.key) : null;
    if (limit === null || limit === undefined) return { ok: true, unlimited: true, limit: null };

    const doc = await OrgUsage.findOne({ organizationID: orgId, period: currentPeriod() }).lean();
    const used = Number(doc?.usage?.[channel] || 0);
    const ok = used + n <= Number(limit);
    return { ok, reason: ok ? undefined : "quota_exceeded", used, limit: Number(limit), remaining: Math.max(0, Number(limit) - used), channel };
};

/**
 * consumeQuota — check, and if allowed, atomically increment usage. Call this
 * right before an actual send. Returns the same shape as checkQuota; when not ok,
 * usage is NOT incremented and the caller should skip the send.
 *
 * Usage is recorded even on unlimited plans (for analytics), but never blocks.
 */
export const consumeQuota = async (orgId, channel, n = 1) => {
    if (!orgId) return { ok: true, skipped: "no_org" };
    const res = await checkQuota(orgId, channel, n);
    if (!res.ok) return res;
    await incUsage(orgId, channel, n);
    if (res.unlimited) return res;
    return { ...res, used: res.used + n, remaining: Math.max(0, res.limit - res.used - n) };
};

/** Current-month (or given period) usage map for an org, for display/analytics. */
export const getUsage = async (orgId, period) => {
    const doc = await OrgUsage.findOne({ organizationID: orgId, period: period || currentPeriod() }).lean();
    return { period: period || currentPeriod(), usage: doc?.usage || {} };
};
