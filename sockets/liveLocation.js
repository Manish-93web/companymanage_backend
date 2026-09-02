// Live Location over Socket.IO — dual-system alongside POST /api/v1/location-tracking/ping
//
// Events the SERVER LISTENS TO:
//   • employee_join   { employeeId: ObjectId, name?, phone? }     — employee app connects
//   • update_location { employeeId, latitude, longitude, speed?, heading?, accuracy? } — GPS ping
//   • admin_join      (no payload)                                — dashboard connects
//   • disconnect                                                   — either side drops
//
// Events the SERVER EMITS to admin sockets (in the per-tenant "admins:<key>" room):
//   • all_locations   Array<{ employeeId, name, phone, organizationID, latitude, longitude,
//                             speed, heading, accuracy, isOnline, lastUpdated }>
//
// Auth model: JWT (employee / HR / admin) passed in the handshake `auth.token` or
// `?token=` query. Connections without a valid token are rejected.
//
// Multi-tenant (single-process, Strategy A): the client also sends its dedicated-tenant
// marker via handshake `auth.tenantCode` / `?tenantCode=` (same value as the X-Tenant-Code
// header). The socket then (a) runs every DB query against that tenant's database, and
// (b) keeps its in-memory presence + admin rooms namespaced per tenant so one tenant's
// admins never see another tenant's employees. No marker → control plane (shared).
//
// Persistence: every `update_location` is also written to the LocationTracking collection
// asynchronously (source='socket') so history / TTL / daily-route queries keep working.

import jwt from "jsonwebtoken"
import mongoose from "mongoose"
import { Employee } from "../models/Employee.model.js"
import { LocationTracking } from "../models/LocationTracking.model.js"
import { ClientLocation } from "../models/ClientLocation.model.js"
import { TenantRegistry } from "../models/TenantRegistry.model.js"
import { Organization } from "../models/Organization.model.js"
import { getModuleToggle } from "../utils/orgFeatureToggles.js"
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds } from "../utils/hierarchy.js"
import { detectZones } from "../utils/geocoding.js"
import { checkGeofenceExit, evaluateGeoAutoAttendance } from "../utils/geofenceAlerts.js"
import { getTenantConnByDbName } from "../utils/tenantConnections.js"
import { runWithTenant } from "../utils/tenantContext.js"

// ── In-memory state (reset on server restart — LocationTracking is the source of truth) ──
// Keys are namespaced by tenant: `${tenantKey}|${employeeId}` so presence never collides
// or leaks across tenants. tenantKey = the uppercased tenant code, or "" for control plane.
const onlineEmployees = new Map()   // tenantKey|employeeId → full state object
const socketMeta = new Map()        // socketId → { role, employeeId?, key?, tenantKey }
const lastPushAt = new Map()        // tenantKey|employeeId → last-broadcast ms (2s dedup)
// Admin sockets live in the socket.io room `admins:${tenantKey}`.

const DEDUP_WINDOW_MS = 2000         // drop update_location events arriving faster than this per employee
const STALE_OFFLINE_MS = 24 * 60 * 60 * 1000   // prune offline employees not seen for 24h
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000     // run prune hourly

const empKey = (tenantKey, employeeId) => `${tenantKey || ''}|${employeeId}`

// Periodic prune: drop offline employees that haven't been seen in 24h, and their dedup timestamps.
setInterval(() => {
    const cutoff = Date.now() - STALE_OFFLINE_MS
    for (const [key, state] of onlineEmployees) {
        if (!state.isOnline && new Date(state.lastUpdated || 0).getTime() < cutoff) {
            onlineEmployees.delete(key)
            lastPushAt.delete(key)
        }
    }
}, CLEANUP_INTERVAL_MS).unref?.()

// Extract JWT from handshake (supports auth.token, query.token, or Authorization header)
const getTokenFromHandshake = (handshake) => {
    return handshake?.auth?.token
        || handshake?.query?.token
        || handshake?.headers?.authorization?.replace(/^Bearer\s+/i, '')
        || null
}

// Tenant marker from the handshake (same value as the X-Tenant-Code header).
const getTenantCodeFromHandshake = (handshake) => {
    return (handshake?.auth?.tenantCode || handshake?.query?.tenantCode || '')
        .toString().toUpperCase().trim()
}

// Resolve the JWT payload. Employee tokens sign `EMid`; HR tokens sign `HRid`; Admin tokens sign `AdminId`.
const resolveActor = (payload) => {
    if (!payload || typeof payload !== 'object') return null
    if (payload.EMid) return { role: 'Employee', id: payload.EMid, orgID: payload.ORGID || null }
    if (payload.AdminId) return { role: 'Admin', id: payload.AdminId, orgID: null }
    if (payload.HRid) {
        // HR acts like admin for this feature (they consume all_locations)
        const hrRole = payload.Role || 'HR'
        return { role: hrRole === 'Admin' ? 'Admin' : 'HR', id: payload.HRid, orgID: payload.ORGID || null }
    }
    return null
}

// Load the zones an employee is allowed to check into (mirrors HandleSubmitLocationPing's
// query in LocationTracking.controller.js) — cached on the in-memory employee state so
// detectZones() runs against a local list instead of hitting ClientLocation on every ping.
const loadAllowedZones = async (emp) => {
    try {
        const ancestorIDs = await fetchAncestorOrganizationIds(emp.organizationID)
        const orgScope = [emp.organizationID, ...ancestorIDs]
        const query = { organizationID: { $in: orgScope }, isActive: true }
        if (emp.allowedLocationIDs?.length > 0) query._id = { $in: emp.allowedLocationIDs }
        return await ClientLocation.find(query).lean()
    } catch (err) {
        console.error('[liveLocation] loadAllowedZones error:', err.message)
        return []
    }
}

// Org-level module gate — the org-wide kill switch ABOVE the per-employee
// `liveTrackingEnabled` check that already sits next to every call site below.
// Real enforcement (not just sidebar cosmetics): stops new location pings from
// being persisted at all once an org turns the module off, regardless of any one
// employee's own flag. Fails OPEN on a lookup error (module stays usable) —
// mirrors requireOrgFeature.js's philosophy for the REST twin of this same gate.
const isLiveTrackingOnForOrg = async (organizationID) => {
    try {
        const org = await Organization.findById(organizationID)
            .select('featuresConfig.moduleToggles featuresConfig.liveTrackingModuleEnabled').lean()
        return getModuleToggle(org, 'liveTrackingModuleEnabled', {
            legacyPath: 'featuresConfig.liveTrackingModuleEnabled', defaultOn: true
        })
    } catch (err) {
        console.error('[liveLocation] isLiveTrackingOnForOrg error:', err.message)
        return true
    }
}

// Shape of the record we broadcast to admins
const buildPublicRecord = (state) => ({
    employeeId: state.employeeId,
    name: state.name,
    phone: state.phone,
    organizationID: state.organizationID,
    latitude: state.latitude,
    longitude: state.longitude,
    speed: state.speed,
    heading: state.heading,
    accuracy: state.accuracy,
    clientLocationID: state.clientLocationID || null,
    clientLocationName: state.clientLocationID
        ? (state.allowedZones?.find(z => String(z._id) === String(state.clientLocationID))?.name || null)
        : null,
    isOnline: state.isOnline,
    lastUpdated: state.lastUpdated
})

// Emit the visible subset to one tenant's admin sockets based on their org scope.
// Admins see all orgs in their tenant; HR sees own org + descendants. Only employees of
// the SAME tenantKey are ever considered, so tenants are fully isolated.
const broadcastToAdmins = (io, tenantKey) => {
    const records = Array.from(onlineEmployees.values())
        .filter(s => (s.tenantKey || '') === (tenantKey || ''))
        .map(buildPublicRecord)
    const room = io.sockets.adapter.rooms.get(`admins:${tenantKey || ''}`)
    if (!room) return
    for (const sid of room) {
        const s = io.sockets.sockets.get(sid)
        if (!s) continue
        const scope = s.data?.adminOrgScope
        if (!scope) {
            s.emit('all_locations', records)
        } else {
            s.emit('all_locations', records.filter(r => scope.includes(String(r.organizationID))))
        }
    }
}

export const registerLiveLocationHandlers = (io) => {
    // ── Auth middleware: reject unauthenticated connections + bind tenant context ──
    io.use(async (socket, next) => {
        try {
            const token = getTokenFromHandshake(socket.handshake)
            if (!token) return next(new Error('AUTH_REQUIRED'))
            const payload = jwt.verify(token, process.env.JWT_SECRET)
            const actor = resolveActor(payload)
            if (!actor) return next(new Error('INVALID_TOKEN'))
            socket.data.actor = actor

            // Resolve the dedicated-tenant connection (if any) once per socket.
            const tenantCode = getTenantCodeFromHandshake(socket.handshake)
            let tenantConn = null, tenantKey = ''
            if (tenantCode) {
                const reg = await TenantRegistry.findOne(
                    { tenantCode, isolation: 'dedicated', status: { $ne: 'suspended' } },
                    { dbName: 1, clusterUri: 1 }
                ).lean()
                if (reg) { tenantConn = getTenantConnByDbName(reg.dbName, reg.clusterUri); tenantKey = tenantCode }
            }
            socket.data.tenantConn = tenantConn
            socket.data.tenantKey = tenantKey
            return next()
        } catch (e) {
            return next(new Error('AUTH_FAILED'))
        }
    })

    io.on('connection', (socket) => {
        const actor = socket.data.actor
        const tConn = socket.data.tenantConn
        const tenantKey = socket.data.tenantKey || ''
        // Run a handler's DB work against this socket's tenant database.
        const withTenant = (fn) => (...args) => (tConn ? runWithTenant(tConn, () => fn(...args)) : fn(...args))

        // ── employee_join ────────────────────────────────────────────────
        socket.on('employee_join', withTenant(async ({ employeeId, name, phone } = {}) => {
            try {
                // Enforce: employee can only join as themselves (no spoofing)
                if (actor.role === 'Employee' && String(employeeId) !== String(actor.id)) return
                if (!employeeId || !mongoose.isValidObjectId(employeeId)) return

                // Hydrate from Employee record (source of truth for name/phone/org)
                const emp = await Employee.findById(employeeId)
                    .select('firstname lastname contactnumber organizationID status liveTrackingEnabled allowedLocationIDs designation department')
                    .lean()
                if (!emp || emp.status !== 'Active' || emp.liveTrackingEnabled === false) {
                    socket.emit('join_rejected', { reason: 'Tracking not enabled for this employee' })
                    return
                }
                if (!(await isLiveTrackingOnForOrg(emp.organizationID))) {
                    socket.emit('join_rejected', { reason: 'Live Tracking module is disabled for this organization' })
                    return
                }

                const allowedZones = await loadAllowedZones(emp)

                const key = empKey(tenantKey, employeeId)
                const prior = onlineEmployees.get(key)
                onlineEmployees.set(key, {
                    employeeId: String(employeeId),
                    tenantKey,
                    name: name || `${emp.firstname || ''} ${emp.lastname || ''}`.trim(),
                    phone: phone || emp.contactnumber || '',
                    organizationID: String(emp.organizationID || ''),
                    designation: emp.designation || null,
                    department: emp.department || null,
                    allowedZones,
                    socketId: socket.id,
                    latitude: prior?.latitude ?? null,
                    longitude: prior?.longitude ?? null,
                    speed: prior?.speed ?? 0,
                    heading: prior?.heading ?? 0,
                    accuracy: prior?.accuracy ?? 0,
                    clientLocationID: prior?.clientLocationID ?? null,
                    isOnline: true,
                    lastUpdated: new Date()
                })
                socketMeta.set(socket.id, { role: 'Employee', employeeId: String(employeeId), key, tenantKey })
                broadcastToAdmins(io, tenantKey)
            } catch (err) {
                console.error('[liveLocation] employee_join error:', err.message)
            }
        }))

        // ── admin_join ───────────────────────────────────────────────────
        socket.on('admin_join', withTenant(async () => {
            try {
                const allowedRoles = ['Admin', 'HR', 'HR-Admin', 'HR-Manager', 'HR-HR', 'Employee']
                if (!allowedRoles.includes(actor.role)) {
                    socket.emit('join_rejected', { reason: 'Not an admin/HR/manager role' })
                    return
                }

                // For Employee tokens, verify the person is actually a manager
                if (actor.role === 'Employee') {
                    const isManager = await Employee.exists({
                        reportingManagerIDs: actor.id,
                        status: 'Active',
                    })
                    if (!isManager) {
                        socket.emit('join_rejected', { reason: 'Manager access required' })
                        return
                    }
                }

                // HR sees own-org + descendants; Admin sees all (within this tenant)
                let adminOrgScope = null
                if (actor.role !== 'Admin' && actor.orgID) {
                    const descendants = await fetchDescendantOrganizationIds(actor.orgID)
                    adminOrgScope = [String(actor.orgID), ...descendants.map(id => String(id))]
                }
                socket.data.adminOrgScope = adminOrgScope
                socket.join(`admins:${tenantKey}`)
                socketMeta.set(socket.id, { role: 'Admin', adminOrgScope, tenantKey })

                // Emit snapshot immediately (this tenant's employees only)
                const all = Array.from(onlineEmployees.values())
                    .filter(s => (s.tenantKey || '') === tenantKey)
                    .map(buildPublicRecord)
                const scoped = adminOrgScope
                    ? all.filter(r => adminOrgScope.includes(String(r.organizationID)))
                    : all
                socket.emit('all_locations', scoped)
            } catch (err) {
                console.error('[liveLocation] admin_join error:', err.message)
            }
        }))

        // ── update_location ──────────────────────────────────────────────
        socket.on('update_location', withTenant(async ({ employeeId, latitude, longitude, speed, heading, accuracy } = {}) => {
            try {
                if (!employeeId || !mongoose.isValidObjectId(employeeId)) return
                // Employee can only update their own location
                if (actor.role === 'Employee' && String(employeeId) !== String(actor.id)) return
                if (typeof latitude !== 'number' || typeof longitude !== 'number') return

                const key = empKey(tenantKey, employeeId)
                // 2-second dedup — drop high-frequency duplicates (protects DB + admin sockets)
                const now = Date.now()
                const last = lastPushAt.get(key) || 0
                const shouldPersist = (now - last) >= DEDUP_WINDOW_MS

                let existing = onlineEmployees.get(key)
                if (!existing) {
                    // Reconnect / cold-start race: hydrate silently from DB for an authenticated employee.
                    if (actor.role === 'Employee' && String(actor.id) === String(employeeId)) {
                        const emp = await Employee.findById(employeeId)
                            .select('firstname lastname contactnumber organizationID status liveTrackingEnabled allowedLocationIDs designation department')
                            .lean()
                        if (!emp || emp.status !== 'Active' || emp.liveTrackingEnabled === false) {
                            socket.emit('join_rejected', { reason: 'Tracking not enabled for this employee' })
                            return
                        }
                        if (!(await isLiveTrackingOnForOrg(emp.organizationID))) {
                            socket.emit('join_rejected', { reason: 'Live Tracking module is disabled for this organization' })
                            return
                        }
                        const allowedZones = await loadAllowedZones(emp)
                        existing = {
                            employeeId: String(employeeId),
                            tenantKey,
                            name: `${emp.firstname || ''} ${emp.lastname || ''}`.trim(),
                            phone: emp.contactnumber || '',
                            organizationID: String(emp.organizationID || ''),
                            designation: emp.designation || null,
                            department: emp.department || null,
                            allowedZones,
                            socketId: socket.id,
                            latitude: null, longitude: null,
                            speed: 0, heading: 0, accuracy: 0,
                            clientLocationID: null,
                            isOnline: true,
                            lastUpdated: new Date()
                        }
                        onlineEmployees.set(key, existing)
                        socketMeta.set(socket.id, { role: 'Employee', employeeId: String(employeeId), key, tenantKey })
                    } else {
                        // Non-employee socket OR employee trying to send updates for someone else — reject.
                        socket.emit('join_rejected', { reason: 'employee_join required before update_location' })
                        return
                    }
                }

                // Detect which assigned zone (if any) this ping falls in, against the
                // employee's cached allowed-zone list — no DB hit per ping.
                const zoneMatches = existing.allowedZones?.length
                    ? detectZones(latitude, longitude, existing.allowedZones, existing.designation, existing.department)
                    : []
                const newZone = zoneMatches[0] || null
                const previousZoneId = existing.clientLocationID || null
                const previousZoneName = existing.allowedZones?.find(z => String(z._id) === String(previousZoneId))?.name

                const updated = {
                    ...existing,
                    socketId: socket.id,
                    latitude,
                    longitude,
                    speed: typeof speed === 'number' ? speed : 0,
                    heading: typeof heading === 'number' ? heading : 0,
                    accuracy: typeof accuracy === 'number' ? accuracy : 0,
                    clientLocationID: newZone?._id || null,
                    isOnline: true,
                    lastUpdated: new Date(now)
                }
                onlineEmployees.set(key, updated)

                if (String(previousZoneId || '') !== String(newZone?._id || '')) {
                    checkGeofenceExit({
                        employeeId, employeeName: existing.name, organizationID: existing.organizationID,
                        previousZoneId, previousZoneName, newZoneId: newZone?._id || null,
                    }).catch(err => console.error('[liveLocation] geofence alert error:', err.message))
                }

                // Dwell-time-debounced auto-attendance evaluator — every raw update_location
                // event (not gated by shouldPersist), since the dwell timer needs continuous
                // observation of the candidate zone, not just persisted/broadcast ones.
                evaluateGeoAutoAttendance({
                    employeeId, organizationID: existing.organizationID,
                    zoneId: newZone?._id || null, zoneName: newZone?.name,
                    lat: latitude, lng: longitude,
                }).catch(err => console.error('[liveLocation] auto-attendance error:', err.message))

                if (shouldPersist) {
                    lastPushAt.set(key, now)
                    // Async persist — don't block the broadcast. Write history row for TTL + replay.
                    const sessionDate = new Date(now); sessionDate.setHours(0, 0, 0, 0)
                    // Persist into the tenant DB (we're already inside runWithTenant).
                    LocationTracking.create({
                        employeeID: employeeId,
                        organizationID: existing.organizationID || undefined,
                        lat: latitude,
                        lng: longitude,
                        accuracy: accuracy ?? null,
                        speed: speed ?? null,
                        heading: heading ?? null,
                        clientLocationID: newZone?._id || null,
                        source: 'socket',
                        sessionDate,
                        timestamp: new Date(now)
                    }).catch(err => console.error('[liveLocation] persist error:', err.message))
                    broadcastToAdmins(io, tenantKey)
                }
                // Under dedup window we STILL keep state fresh but don't persist/broadcast
            } catch (err) {
                console.error('[liveLocation] update_location error:', err.message)
            }
        }))

        // ── disconnect ───────────────────────────────────────────────────
        // No DB work — only in-memory state + broadcast, so no tenant wrapping needed.
        socket.on('disconnect', () => {
            const meta = socketMeta.get(socket.id)
            socketMeta.delete(socket.id)
            if (!meta) return
            if (meta.role === 'Admin') {
                // socket.io auto-removes from the admins room; no other state to clear
                return
            }
            if (meta.role === 'Employee' && meta.key) {
                const state = onlineEmployees.get(meta.key)
                if (state && state.socketId === socket.id) {
                    onlineEmployees.set(meta.key, { ...state, isOnline: false, lastUpdated: new Date() })
                    broadcastToAdmins(io, meta.tenantKey || '')
                }
            }
        })
    })
}
