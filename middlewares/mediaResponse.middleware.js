// ─────────────────────────────────────────────────────────────────────────────
//  mediaResponse.middleware.js  —  rewrite public-media blob refs → signed URLs
// ─────────────────────────────────────────────────────────────────────────────
//  Image fields (selfies on attendance/visit logs, org logos) are stored as blob
//  refs ("azure:…"). A browser <img> can't load a private blob, so on the way OUT
//  we rewrite every public-media ref into a short-lived signed /api/v1/media URL
//  (utils/mediaUrl.toMediaUrl). Because these fields ride along implicitly inside
//  spread/lean/populated documents across ~28 endpoints, doing this at res.json
//  time — rather than hand-editing each site — is the only way to catch them all
//  (including future ones).
//
//  SAFE BY DESIGN: toMediaUrl only signs refs in PUBLIC_MEDIA_CATEGORIES
//  (selfies / visit-photos / org-branding). Sensitive refs (tax-proofs, form16,
//  resumes) pass through untouched and remain behind the ownership-checked
//  /api/v1/secure-file proxy. Legacy inline data-URIs and http(s) URLs also pass
//  through unchanged.
//
//  Mount app-wide (before routes). The walk short-circuits on primitives and only
//  materialises a Mongoose document (via its own toJSON) the first time it meets
//  one, so semantics match what res.json would have produced.
// ─────────────────────────────────────────────────────────────────────────────
import { toMediaUrl } from "../utils/mediaUrl.js";

const transform = (v) => {
    if (v === null || v === undefined) return v;
    const t = typeof v;
    if (t === "string") return toMediaUrl(v);
    if (t !== "object") return v; // number, boolean, etc.
    if (v instanceof Date || Buffer.isBuffer(v) || v._bsontype) return v; // Date / Buffer / ObjectId
    // Mongoose document or subdocument → convert to a plain object once (honours the
    // schema's toJSON transforms/virtuals), then walk the plain result.
    if (typeof v.toJSON === "function") v = v.toJSON();
    if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) v[i] = transform(v[i]);
        return v;
    }
    for (const k of Object.keys(v)) v[k] = transform(v[k]);
    return v;
};

export const mediaResponseRewrite = (req, res, next) => {
    const originalJson = res.json.bind(res);
    res.json = (body) => {
        try {
            body = transform(body);
        } catch {
            /* never let response rewriting break an API response */
        }
        return originalJson(body);
    };
    next();
};
