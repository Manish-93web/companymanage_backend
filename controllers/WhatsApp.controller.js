import { WhatsAppLog } from "../models/WhatsAppLog.model.js";

/**
 * WhatsApp controller — Pinnacle delivery webhook + admin logs/analytics.
 */

// Status precedence so a late callback can't downgrade (e.g. a stray "sent" after "read").
const STATUS_RANK = { queued: 0, sent: 1, delivered: 2, read: 3 };

// Recursively collect every `statuses: [...]` array found anywhere in the payload.
// Handles Meta Cloud shape (entry[].changes[].value.statuses[]) and flatter Pinnacle variants.
const collectStatuses = (node, out = []) => {
    if (!node || typeof node !== "object") return out;
    if (Array.isArray(node.statuses)) out.push(...node.statuses);
    for (const key of Object.keys(node)) {
        const v = node[key];
        if (Array.isArray(v)) v.forEach(item => collectStatuses(item, out));
        else if (v && typeof v === "object") collectStatuses(v, out);
    }
    return out;
};

const tsToDate = (ts) => {
    if (!ts) return new Date();
    const n = Number(ts);
    if (!Number.isNaN(n)) return new Date(n > 1e12 ? n : n * 1000); // sec vs ms epoch
    const d = new Date(ts);
    return Number.isNaN(d.getTime()) ? new Date() : d;
};

// ── POST /api/v1/whatsapp/webhook — Pinnacle delivery status callback (PUBLIC) ──
export const HandleWhatsAppWebhook = async (req, res) => {
    // Always 200 fast — providers retry/disable webhooks that error or hang.
    try {
        // Optional shared-secret check (set PINNACLE_WEBHOOK_SECRET + configure ?token= in Pinnacle)
        const secret = process.env.PINNACLE_WEBHOOK_SECRET;
        if (secret && req.query.token !== secret && req.headers["x-webhook-token"] !== secret) {
            return res.status(401).json({ success: false, message: "Invalid webhook token" });
        }

        const statuses = collectStatuses(req.body || {});
        let updated = 0;

        for (const st of statuses) {
            const messageId = st.id || st.message_id || st.wamid;
            const status = (st.status || "").toLowerCase();
            if (!messageId || !status) continue;

            const log = await WhatsAppLog.findOne({ messageId }).select("status").lean();
            if (!log) continue; // unknown message (not sent by us / not yet persisted)

            const set = {};
            const when = tsToDate(st.timestamp);

            if (status === "failed") {
                set.status = "failed";
                set.failedAt = when;
                const errTitle = st.errors?.[0]?.title || st.errors?.[0]?.message || st.error?.title;
                if (errTitle) set.errorMessage = String(errTitle);
            } else if (STATUS_RANK[status] !== undefined) {
                // Don't downgrade (and never overwrite a terminal "failed")
                const curRank = STATUS_RANK[log.status] ?? -1;
                if (log.status !== "failed" && STATUS_RANK[status] > curRank) {
                    set.status = status;
                }
                if (status === "delivered") set.deliveredAt = when;
                if (status === "read") { set.readAt = when; set.deliveredAt = set.deliveredAt || when; }
                if (status === "sent") set.sentAt = set.sentAt || when;
            } else {
                continue;
            }

            if (Object.keys(set).length) {
                await WhatsAppLog.updateOne({ messageId }, { $set: set });
                updated++;
            }
        }

        return res.status(200).json({ success: true, received: statuses.length, updated });
    } catch (error) {
        console.error("[WhatsAppWebhook] error:", error.message);
        // Still 200 so the provider doesn't disable the webhook over a transient error.
        return res.status(200).json({ success: false, message: error.message });
    }
};

// ── GET /api/v1/whatsapp/webhook — verification handshake (PUBLIC, optional) ──
export const HandleWhatsAppWebhookVerify = (req, res) => {
    // Meta-style: echo hub.challenge when verify token matches. Pinnacle may not use this.
    const verifyToken = process.env.PINNACLE_WEBHOOK_SECRET;
    const mode = req.query["hub.mode"];
    const token = req.query["hub.verify_token"];
    const challenge = req.query["hub.challenge"];
    if (mode === "subscribe" && verifyToken && token === verifyToken) {
        return res.status(200).send(challenge);
    }
    return res.status(200).send("WhatsApp webhook endpoint is live");
};

// ── GET /api/v1/whatsapp/logs — Admin: per-org analytics + message list ──
// Query: orgID?, status?, from?, to?, page?, limit?
export const HandleGetWhatsAppLogs = async (req, res) => {
    try {
        const { orgID, status, from, to } = req.query;
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));

        const match = {};
        if (orgID) match.organizationID = orgID;
        if (status) match.status = status;
        if (from || to) {
            match.createdAt = {};
            if (from) match.createdAt.$gte = new Date(from);
            if (to) match.createdAt.$lte = new Date(to);
        }

        // Overall summary for the current filter
        const summaryAgg = await WhatsAppLog.aggregate([
            { $match: match },
            { $group: { _id: "$status", count: { $sum: 1 } } },
        ]);
        const summary = { total: 0, queued: 0, sent: 0, delivered: 0, read: 0, failed: 0 };
        summaryAgg.forEach(s => { summary[s._id] = s.count; summary.total += s.count; });

        // Per-org breakdown (only when not already filtered to one org)
        let perOrg = [];
        if (!orgID) {
            perOrg = await WhatsAppLog.aggregate([
                { $match: match },
                { $group: {
                    _id: "$organizationID",
                    total: { $sum: 1 },
                    sent: { $sum: { $cond: [{ $eq: ["$status", "sent"] }, 1, 0] } },
                    delivered: { $sum: { $cond: [{ $eq: ["$status", "delivered"] }, 1, 0] } },
                    read: { $sum: { $cond: [{ $eq: ["$status", "read"] }, 1, 0] } },
                    failed: { $sum: { $cond: [{ $eq: ["$status", "failed"] }, 1, 0] } },
                    employeeSet: { $addToSet: "$employeeID" },
                } },
                { $lookup: { from: "organizations", localField: "_id", foreignField: "_id", as: "org" } },
                { $project: {
                    organizationID: "$_id", _id: 0, total: 1, sent: 1, delivered: 1, read: 1, failed: 1,
                    // distinct employees reached (drop null entries — HR/explicit-phone sends)
                    uniqueEmployees: { $size: { $setDifference: ["$employeeSet", [null]] } },
                    orgName: { $ifNull: [{ $arrayElemAt: ["$org.name", 0] }, "—"] },
                } },
                { $sort: { total: -1 } },
            ]);
        }

        // By-template breakdown (which message type, how many, delivered/read)
        const byTemplate = await WhatsAppLog.aggregate([
            { $match: match },
            { $group: {
                _id: { event: "$event", templateName: "$templateName" },
                total: { $sum: 1 },
                delivered: { $sum: { $cond: [{ $eq: ["$status", "delivered"] }, 1, 0] } },
                read: { $sum: { $cond: [{ $eq: ["$status", "read"] }, 1, 0] } },
                failed: { $sum: { $cond: [{ $eq: ["$status", "failed"] }, 1, 0] } },
            } },
            { $project: { _id: 0, event: "$_id.event", templateName: "$_id.templateName", total: 1, delivered: 1, read: 1, failed: 1 } },
            { $sort: { total: -1 } },
        ]);

        const totalItems = await WhatsAppLog.countDocuments(match);
        const items = await WhatsAppLog.find(match)
            .sort({ createdAt: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .populate("organizationID", "name")
            .populate("employeeID", "firstname lastname empCode")
            .lean();

        return res.status(200).json({
            success: true,
            summary,
            perOrg,
            byTemplate,
            items,
            page,
            limit,
            totalItems,
            totalPages: Math.ceil(totalItems / limit),
        });
    } catch (error) {
        console.error("[WhatsAppLogs] error:", error.message);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── GET /api/v1/whatsapp/logs/export — Admin: download filtered logs as CSV ──
// Self-contained, provider-independent export (keeps your reports if you switch BSP).
export const HandleExportWhatsAppLogs = async (req, res) => {
    try {
        const { orgID, status, from, to } = req.query;
        const match = {};
        if (orgID) match.organizationID = orgID;
        if (status) match.status = status;
        if (from || to) {
            match.createdAt = {};
            if (from) match.createdAt.$gte = new Date(from);
            if (to) match.createdAt.$lte = new Date(to);
        }

        const MAX = 50000; // safety cap
        const rows = await WhatsAppLog.find(match)
            .sort({ createdAt: -1 })
            .limit(MAX)
            .populate("organizationID", "name")
            .populate("employeeID", "firstname lastname empCode")
            .lean();

        const esc = (v) => {
            const s = v === null || v === undefined ? "" : String(v);
            return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const iso = (d) => (d ? new Date(d).toISOString() : "");
        const header = [
            "createdAt", "organization", "employee", "empCode", "recipientType", "to",
            "event", "template", "status", "provider", "message", "messageId",
            "sentAt", "deliveredAt", "readAt", "failedAt", "error",
        ];
        const lines = [header.join(",")];
        for (const r of rows) {
            const emp = r.employeeID ? `${r.employeeID.firstname || ""} ${r.employeeID.lastname || ""}`.trim() : "";
            lines.push([
                iso(r.createdAt), r.organizationID?.name || "", emp, r.employeeID?.empCode || "",
                r.recipientType || "", r.to || "", r.event || "", r.templateName || "",
                r.status || "", r.provider || "", r.messageBody || "", r.messageId || "",
                iso(r.sentAt), iso(r.deliveredAt), iso(r.readAt), iso(r.failedAt), r.errorMessage || "",
            ].map(esc).join(","));
        }

        const stamp = new Date().toISOString().slice(0, 10);
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="whatsapp-logs-${stamp}.csv"`);
        return res.status(200).send("﻿" + lines.join("\n")); // BOM for Excel UTF-8
    } catch (error) {
        console.error("[WhatsAppLogsExport] error:", error.message);
        return res.status(500).json({ success: false, message: error.message });
    }
};
