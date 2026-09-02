// ─────────────────────────────────────────────────────────────────────────────
//  Model registry  —  tenant-aware model proxies (Strategy A)
// ─────────────────────────────────────────────────────────────────────────────
//  Each model file exports a Proxy instead of a fixed compiled model:
//    export const Employee = tenantModel('Employee', EmployeeSchema)   // tenant data
//    export const Admin    = controlModel('Admin', AdminSchema)        // control plane only
//
//  At CALL time the proxy resolves the right connection:
//    - tenantModel: active tenant connection (from AsyncLocalStorage) if a request
//      carried a valid X-Tenant-Code; otherwise the default connection (control
//      plane DB = pooled/shared tenants — exactly today's behaviour).
//    - controlModel: ALWAYS the default connection (Admin, TenantRegistry,
//      TenantDirectory, Plan live only in the control-plane DB).
//
//  Controllers/services keep calling `Employee.find(...)` etc. unchanged — only the
//  81 model files get a one-line swap. No global monkey-patching (explicit > magic).
// ─────────────────────────────────────────────────────────────────────────────
import mongoose from 'mongoose'
import { getTenantConn } from './tenantContext.js'

// name → schema, for every TENANT-scoped model. Used to eager-register all schemas
// on a freshly-opened tenant connection so cross-model populate() works there.
const tenantSchemas = new Map()

export const getAllTenantSchemas = () => tenantSchemas

/**
 * Resolve a model BY NAME on the correct connection — for the few places that look
 * models up dynamically (audit logger, assignment rules) instead of importing the
 * proxy. Only KNOWN tenant models follow the active tenant connection; control models
 * and any unknown name stay on the default (control-plane) connection.
 */
export const getModel = (name) => {
    const conn = getTenantConn()
    if (!conn || !tenantSchemas.has(name)) return mongoose.model(name)
    return conn.models[name] || conn.model(name, tenantSchemas.get(name))
}

// Get (compiling if needed) a model bound to a specific connection.
const modelOn = (conn, name, schema) =>
    conn.models[name] || conn.model(name, schema)

const buildProxy = (name, { control }) => {
    const resolve = () => {
        if (control) return mongoose.model(name)            // always control plane
        const conn = getTenantConn()
        if (!conn) return mongoose.model(name)              // no tenant ctx → default
        return modelOn(conn, name, tenantSchemas.get(name)) // tenant DB
    }
    // The proxy target is a function so the `construct` trap (new Model()) works.
    return new Proxy(function () {}, {
        get(_t, prop) {
            const m = resolve()
            const v = m[prop]
            return typeof v === 'function' ? v.bind(m) : v
        },
        set(_t, prop, value) {
            resolve()[prop] = value
            return true
        },
        construct(_t, args) {
            const M = resolve()
            return new M(...args)
        },
    })
}

/**
 * Tenant-scoped model (org data). Registers the schema on the default connection
 * (for control-plane/shared requests + ref resolution) and tracks it for tenant
 * connections. Returns a connection-resolving proxy.
 */
export const tenantModel = (name, schema) => {
    tenantSchemas.set(name, schema)
    if (!mongoose.models[name]) mongoose.model(name, schema)
    return buildProxy(name, { control: false })
}

/** Control-plane-only model (Admin, TenantRegistry, TenantDirectory, Plan). */
export const controlModel = (name, schema) => {
    if (!mongoose.models[name]) mongoose.model(name, schema)
    return buildProxy(name, { control: true })
}
