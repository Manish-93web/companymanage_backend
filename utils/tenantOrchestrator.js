import crypto from 'crypto'

/**
 * Tenant instance orchestrator — brings up the per-tenant backend PROCESS for a
 * dedicated-DB tenant (Strategy B: instance-per-tenant). Pluggable: tries PM2
 * (single-host default); if PM2 isn't installed, falls back to "manual" mode
 * (records intent; an ops engineer / container platform starts the process).
 *
 * It never persists the JWT secret value into the DB — only into the spawned
 * process's environment (PM2 keeps it across restarts via `pm2 save`).
 */

/** Replace the database path segment of a Mongo connection string. */
export const withDbName = (uri, dbName) => {
    if (!uri) return uri
    // mongodb[+srv]://user:pass@host[:port]/<db>?<query>  → swap <db>
    return uri.replace(/(\/\/[^/]+)\/[^?]*(\?|$)/, `$1/${dbName}$2`)
}

/** Pick the next free port for a new instance (max existing + 1, base 4100). */
export const nextInstancePort = (existingPorts = [], base = 4100) => {
    const used = existingPorts.filter(p => Number.isFinite(p))
    return used.length ? Math.max(base - 1, ...used) + 1 : base
}

/**
 * Start (or register) a dedicated tenant instance.
 *
 * @param {Object}  opts
 * @param {String}  opts.clusterUri   base Mongo URI (control-plane cluster)
 * @param {String}  opts.dbName       dedicated database name
 * @param {String}  opts.tenantCode   uppercased tenant code
 * @param {Number}  opts.port         port the instance listens on
 * @param {String}  opts.ownerEmail   owner HR email (instance self-assigns Owner role on boot)
 * @param {String}  [opts.scriptPath] entry script (defaults to backend index.js)
 * @returns {Promise<{mode, instanceBaseURL, instancePort, jwtSecretRef}>}
 */
export const startTenantInstance = async ({ clusterUri, dbName, tenantCode, port, ownerEmail, scriptPath = 'index.js' }) => {
    const jwtSecret = crypto.randomBytes(48).toString('hex')
    const jwtSecretRef = `TENANT_${tenantCode}_JWT`
    const mongoUri = withDbName(clusterUri, dbName)
    const env = {
        ...process.env,
        MONGODB_URI: mongoUri,
        JWT_SECRET: jwtSecret,
        PORT: String(port),
        TENANT_CODE: tenantCode,
        TENANT_OWNER_EMAIL: ownerEmail || '',
    }

    // Try PM2 (optional dependency). If absent, return manual mode.
    let pm2
    try {
        pm2 = (await import('pm2')).default
    } catch {
        return { mode: 'manual', instanceBaseURL: '', instancePort: port, jwtSecretRef }
    }

    await new Promise((resolve, reject) => {
        pm2.connect((err) => (err ? reject(err) : resolve()))
    })
    try {
        await new Promise((resolve, reject) => {
            pm2.start({
                name: `digitalbrandai-tenant-${tenantCode}`,
                script: scriptPath,
                env,
                instances: 1,
                exec_mode: 'fork',
                autorestart: true,
            }, (err) => (err ? reject(err) : resolve()))
        })
    } finally {
        pm2.disconnect()
    }

    return {
        mode: 'pm2',
        instanceBaseURL: `http://127.0.0.1:${port}`,
        instancePort: port,
        jwtSecretRef,
    }
}

/** Stop a tenant instance (best-effort; no-op if PM2 absent). */
export const stopTenantInstance = async (tenantCode) => {
    let pm2
    try { pm2 = (await import('pm2')).default } catch { return { mode: 'manual' } }
    await new Promise((resolve, reject) => pm2.connect(e => e ? reject(e) : resolve()))
    try {
        await new Promise((resolve) => pm2.stop(`digitalbrandai-tenant-${tenantCode}`, () => resolve()))
    } finally {
        pm2.disconnect()
    }
    return { mode: 'pm2' }
}

/** Start a previously-stopped tenant instance (best-effort). */
export const restartTenantInstance = async (tenantCode) => {
    let pm2
    try { pm2 = (await import('pm2')).default } catch { return { mode: 'manual' } }
    await new Promise((resolve, reject) => pm2.connect(e => e ? reject(e) : resolve()))
    try {
        await new Promise((resolve) => pm2.restart(`digitalbrandai-tenant-${tenantCode}`, () => resolve()))
    } finally {
        pm2.disconnect()
    }
    return { mode: 'pm2' }
}
