/**
 * Tenant-routing gateway — the SINGLE public API URL for all clients (shared + dedicated).
 *
 * Strategy B routing: clients always hit this one URL. The gateway reads the tenant
 * marker on each request (`X-Tenant-Code` header, or the Host header as a fallback) and
 * forwards:
 *   - dedicated + active tenant → that tenant's instanceBaseURL (its own DB)
 *   - shared / unknown / not-active → the control-plane backend (ems_saint)
 *
 * The routing table is the control-plane `TenantRegistry` collection, read directly and
 * cached with a short TTL (refreshed on its own; provisioning/suspend take effect within
 * one TTL window). Login is proxied the same way — the token is minted on the target
 * instance, so no auth logic lives here.
 *
 * Run as a separate process:  node gateway/index.js   (deps installed in gateway/)
 * Env:
 *   GATEWAY_PORT       port the gateway listens on (default 8080)
 *   MONGODB_URI        control-plane connection string (to read TenantRegistry)
 *   CONTROL_PLANE_URL  where shared traffic goes (default http://127.0.0.1:4000)
 *   REGISTRY_TTL_MS    routing-cache TTL (default 15000)
 */
import http from 'http'
import httpProxy from 'http-proxy'
import { MongoClient } from 'mongodb'

const GATEWAY_PORT = Number(process.env.GATEWAY_PORT || 8080)
const MONGODB_URI = process.env.MONGODB_URI
const CONTROL_PLANE_URL = process.env.CONTROL_PLANE_URL || 'http://127.0.0.1:4000'
const REGISTRY_TTL_MS = Number(process.env.REGISTRY_TTL_MS || 15000)

if (!MONGODB_URI) {
    console.error('[GATEWAY] MONGODB_URI is required to read the tenant registry.')
    process.exit(1)
}

const proxy = httpProxy.createProxyServer({ changeOrigin: true, xfwd: true })
proxy.on('error', (err, req, res) => {
    console.error('[GATEWAY] proxy error:', err.message)
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ success: false, message: 'Upstream tenant instance unavailable.' }))
})

// ── Routing cache ─────────────────────────────────────────────────────────────
let byTenantCode = new Map()   // TENANTCODE → instanceBaseURL
let byHost = new Map()         // host       → instanceBaseURL
let lastLoad = 0
let mongo

const loadRegistry = async () => {
    if (!mongo) {
        mongo = new MongoClient(MONGODB_URI)
        await mongo.connect()
    }
    const rows = await mongo.db().collection('tenantregistries')
        .find({ isolation: 'dedicated', status: 'active', instanceBaseURL: { $ne: '' } })
        .project({ tenantCode: 1, host: 1, instanceBaseURL: 1 }).toArray()
    const tc = new Map(), h = new Map()
    for (const r of rows) {
        if (r.tenantCode && r.instanceBaseURL) tc.set(r.tenantCode.toUpperCase(), r.instanceBaseURL)
        if (r.host && r.instanceBaseURL) h.set(r.host.toLowerCase(), r.instanceBaseURL)
    }
    byTenantCode = tc; byHost = h; lastLoad = Date.now()
}

const ensureFresh = async () => {
    if (Date.now() - lastLoad > REGISTRY_TTL_MS) {
        try { await loadRegistry() } catch (e) { console.error('[GATEWAY] registry reload failed:', e.message) }
    }
}

const targetFor = (req) => {
    const code = (req.headers['x-tenant-code'] || '').toString().toUpperCase().trim()
    if (code && byTenantCode.has(code)) return byTenantCode.get(code)
    const host = (req.headers['host'] || '').toString().toLowerCase().split(':')[0]
    if (host && byHost.has(host)) return byHost.get(host)
    return CONTROL_PLANE_URL // shared / unknown
}

const server = http.createServer(async (req, res) => {
    await ensureFresh()
    proxy.web(req, res, { target: targetFor(req) })
})

// Proxy websockets too (future-proofing for any realtime endpoints).
server.on('upgrade', async (req, socket, head) => {
    await ensureFresh()
    proxy.ws(req, socket, head, { target: targetFor(req) })
})

const start = async () => {
    await loadRegistry()
    server.listen(GATEWAY_PORT, () => {
        console.log(`[GATEWAY] listening on ${GATEWAY_PORT} → shared=${CONTROL_PLANE_URL}, dedicated tenants=${byTenantCode.size}`)
    })
}
start().catch(e => { console.error('[GATEWAY] failed to start:', e.message); process.exit(1) })
