import crypto from "crypto"
import { Employee } from "../models/Employee.model.js"
import { Organization } from "../models/Organization.model.js"
import { Attendance } from "../models/Attendance.model.js"
import { fetchEntireTreeIds } from "../utils/hierarchy.js"
import { guardOrgScope, resolveListOrgIds } from "../utils/orgScopeGuard.js"
import { enqueueUserSync, drainCommandsForPoll } from "../utils/admsCommandQueue.js"
import { HandleBiometricPunch } from "./Attendance.controller.js"
import { logAction } from "../utils/logger.js"

// ─────────────────────────────────────────────────────────────────────────────
// Biometric device integration — ingest layer.
//
// Two channels funnel into the ONE punch core (HandleBiometricPunch in
// Attendance.controller.js), which reuses the same check-in/out persistence as the
// app/geo paths:
//   1. Generic JSON webhook   → POST /api/v1/biometric/ingest   (auth: X-Device-Key)
//   2. Native ZKTeco/eSSL ADMS → /iclock/cdata + /iclock/getrequest (auth: device serial)
//
// These endpoints are PUBLIC (no user JWT) — a physical machine is the caller. They are
// mounted after resolveTenantDb, so a device that sends X-Tenant-Code (or hits a
// tenant-coded ADMS path) is already routed to the correct tenant DB before we run.
// ─────────────────────────────────────────────────────────────────────────────

// Map a device/gateway direction hint to 'in' | 'out' | null(auto-pair).
// NOTE: ZKTeco status 0 is the device DEFAULT (sent for every punch on many units), so it is
// intentionally treated as null → let auto-pairing decide. Only an explicit out/1 is honoured
// as a checkout; explicit in/i as a checkin.
const normalizeDirection = (raw) => {
    if (raw === null || raw === undefined) return null
    const s = String(raw).trim().toLowerCase()
    if (["out", "1", "checkout", "check-out", "o"].includes(s)) return "out"
    if (["in", "checkin", "check-in", "i"].includes(s)) return "in"
    return null
}

// Resolve which employee a device user-id belongs to.
//  1. The device's own org, by biometricId, then empCode.
//  2. If allowGroupPunch, the whole group tree (traveling employee at a sibling branch) —
//     biometricId first (intended group-unique), empCode only when unambiguous.
// Returns { employee, status: 'matched' | 'not-found' | 'ambiguous' }.
//
// Why the empCode handling differs by scope: empCode is unique PER ORG (compound index
// {organizationID, empCode}), NOT across a group — every child company can legitimately have its
// own "EMP001". So:
//   • Own-org scope  → empCode fallback is always safe (unique within that one org).
//   • Group scope    → empCode can collide across child orgs; we accept it ONLY if it resolves to
//                      exactly one active employee, else we refuse to guess ('ambiguous') and the
//                      employee must be given a group-unique biometricId.
const resolvePunchEmployee = async (deviceOrg, userId) => {
    const uid = String(userId).trim()
    const orgId = deviceOrg._id
    const projection = "_id organizationID firstname lastname"

    // 1. Device's own org — biometricId then empCode; both are unique within a single org.
    let emp = await Employee.findOne({ organizationID: orgId, biometricId: uid, status: "Active" }).select(projection)
    if (!emp) emp = await Employee.findOne({ organizationID: orgId, empCode: uid, status: "Active" }).select(projection)
    if (emp) return { employee: emp, status: "matched" }

    // 2. Group scope (traveling employee at a sibling company's machine) — only if allowed.
    if (deviceOrg.biometricConfig?.allowGroupPunch) {
        const groupIds = await fetchEntireTreeIds(orgId)

        // biometricId is required to be group-unique for cross-org punches → single safe match.
        emp = await Employee.findOne({ organizationID: { $in: groupIds }, biometricId: uid, status: "Active" }).select(projection)
        if (emp) return { employee: emp, status: "matched" }

        // empCode fallback across the group: accept ONLY when exactly one employee matches.
        // (limit(2) is enough to detect "more than one" without scanning everyone.)
        const byCode = await Employee.find({ organizationID: { $in: groupIds }, empCode: uid, status: "Active" })
            .select(projection).limit(2)
        if (byCode.length === 1) return { employee: byCode[0], status: "matched" }
        if (byCode.length > 1) return { employee: null, status: "ambiguous" }
    }
    return { employee: null, status: "not-found" }
}

// Build the human device label + fixed location from a registered device (or bare serial).
const describeDevice = (org, serial) => {
    const device = (org.biometricConfig?.devices || []).find(d => d.serial === serial) || null
    const deviceLabel = `${serial || "device"}${device?.name ? ` (${device.name})` : ""} @ ${org.name}`
    const deviceLocation = (device?.lat && device?.lng) ? `${device.lat}, ${device.lng}` : null
    const sitePart = device?.name || device?.location || null
    const deviceLocationName = `${org.name}${sitePart ? ` — ${sitePart}` : ""}`
    return { device, deviceLabel, deviceLocation, deviceLocationName }
}

// Stamp lastSeenAt on a registered device (device health for the monitor page). Best-effort.
// Throttled: a device may poll every few seconds, so we persist at most once per minute — enough
// for the "online = seen within 15 min" indicator without hammering the DB.
const touchDevice = async (org, device) => {
    if (!device) return
    const now = Date.now()
    if (device.lastSeenAt && (now - new Date(device.lastSeenAt).getTime()) < 60000) return
    try {
        device.lastSeenAt = new Date()
        org.markModified("biometricConfig")
        await org.save()
        Organization.clearCache(org._id)
    } catch { /* non-fatal */ }
}

// Mark a device "seen" from its serial — used by the ADMS handshake/heartbeat so the machine shows
// Online in the monitor page the moment it connects, even before any punch.
const markDeviceSeenBySerial = async (org, serial) => {
    const device = (org?.biometricConfig?.devices || []).find(d => d.serial === serial)
    await touchDevice(org, device)
}

// Run one batch of punches through the core and return per-punch results.
const processPunches = async (org, serial, punches) => {
    const { device, deviceLabel, deviceLocation, deviceLocationName } = describeDevice(org, serial)
    const results = []
    for (const p of punches) {
        const userId = p.userId ?? p.pin ?? p.PIN ?? p.empCode
        if (userId === undefined || userId === null || userId === "") {
            results.push({ userId: null, status: "skipped", reason: "no-userId" })
            continue
        }
        const { employee: emp, status: matchStatus } = await resolvePunchEmployee(org, userId)
        if (!emp) {
            // 'ambiguous' = the empCode exists in multiple group orgs — assign a group-unique
            // biometricId to this employee to disambiguate. Reported distinctly so HR can act.
            results.push({ userId, status: matchStatus === "ambiguous" ? "ambiguous-empcode" : "unknown-user" })
            continue
        }
        const r = await HandleBiometricPunch({
            employeeID: emp._id,
            deviceOrgID: org._id,
            deviceLabel, deviceLocation, deviceLocationName,
            punchTime: p.time || p.timestamp || p.datetime || p.dateTime,
            direction: normalizeDirection(p.direction ?? p.status ?? p.type),
            facePhoto: p.facePhoto || p.photo || p.image || null,
        })
        results.push({ userId, employeeID: emp._id, status: r.ok ? "recorded" : "skipped", reason: r.reason })
    }
    await touchDevice(org, device)
    return results
}

// ── Channel 1: generic JSON webhook ─────────────────────────────────────────
// POST /api/v1/biometric/ingest
// Header: X-Device-Key: <org biometricConfig.deviceKey>
// Body:   { deviceSerial, punches: [{ userId, time, direction?, facePhoto? }, ...] }
export const HandleBiometricIngest = async (req, res) => {
    try {
        const key = req.headers["x-device-key"] || req.body?.deviceKey
        if (!key) return res.status(401).json({ success: false, message: "Missing device key" })

        const org = await Organization.findOne({
            "biometricConfig.deviceKey": key,
            "biometricConfig.enabled": true,
        })
        if (!org) return res.status(401).json({ success: false, message: "Invalid or disabled device key" })

        const proto = org.biometricConfig.protocol
        if (proto !== "Webhook" && proto !== "Both") {
            return res.status(403).json({ success: false, message: "Webhook channel not enabled for this organization" })
        }

        const { deviceSerial, punches } = req.body || {}
        if (!Array.isArray(punches) || punches.length === 0) {
            return res.status(400).json({ success: false, message: "punches[] is required" })
        }

        const results = await processPunches(org, deviceSerial, punches)
        const recorded = results.filter(r => r.status === "recorded").length
        return res.status(200).json({ success: true, recorded, total: results.length, results })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || "Server error" })
    }
}

// ── Channel 2: native ZKTeco/eSSL ADMS push protocol ────────────────────────
// Devices are configured with this server as their "cloud/ADMS server". They handshake on
// GET /iclock/cdata and GET /iclock/getrequest, and upload punches on POST /iclock/cdata.
// The device is identified by its serial number (SN query param), which must be registered
// under some org's biometricConfig.devices. (Dedicated-DB tenants: the device must reach a
// tenant-coded path so resolveTenantDb has already selected the right DB — see routes.)
const findOrgByDeviceSerial = async (serial) => {
    if (!serial) return null
    return Organization.findOne({
        "biometricConfig.devices.serial": serial,
        "biometricConfig.enabled": true,
        "biometricConfig.protocol": { $in: ["ADMS", "Both"] },
    })
}

// GET /iclock/cdata?SN=..&options=all..  — device init handshake; returns operating params.
// GET /iclock/getrequest?SN=..           — server→device command queue (none → OK).
export const HandleAdmsGetRequest = async (req, res) => {
    const sn = req.query.SN || req.query.sn
    const org = await findOrgByDeviceSerial(sn)
    res.set("Content-Type", "text/plain")
    if (!org) return res.status(200).send("OK")

    // Any handshake/heartbeat means the machine is connected → mark it seen (shows Online in HRMS).
    await markDeviceSeenBySerial(org, sn)

    // Only the init call carries ?options=all — respond with realtime-push params.
    if (req.query.options) {
        return res.status(200).send(
            [
                `GET OPTION FROM: ${sn}`,
                "ErrorDelay=30",
                "Delay=10",
                "TransTimes=00:00;14:00",
                "TransInterval=1",
                "TransFlag=1111000000",
                "Realtime=1",
                "Encrypt=0",
            ].join("\n")
        )
    }

    // Plain heartbeat: drain any queued server→device commands (time-sync auto-arms here, plus any
    // pending user-name pushes). Empty → OK. The device runs each C:<id>:<cmd> and reports back on
    // POST /iclock/devicecmd.
    const commands = drainCommandsForPoll(sn, org.timezone)
    return res.status(200).send(commands.length ? commands.join("\n") : "OK")
}

// POST /iclock/devicecmd?SN=..  — device reports the result of a queued command. We just ack.
export const HandleAdmsDeviceCmd = async (req, res) => {
    res.set("Content-Type", "text/plain")
    return res.status(200).send("OK")
}

// POST /iclock/cdata?SN=..&table=ATTLOG — real-time punch upload. Body is tab-delimited rows:
//   PIN \t YYYY-MM-DD HH:MM:SS \t status \t verify \t workcode ...
export const HandleAdmsCdata = async (req, res) => {
    try {
        const sn = req.query.SN || req.query.sn
        res.set("Content-Type", "text/plain")

        const org = await findOrgByDeviceSerial(sn)
        if (!org) return res.status(200).send("OK")
        await markDeviceSeenBySerial(org, sn)

        const table = (req.query.table || "").toUpperCase()
        // Non-attendance tables (OPERLOG/ATTPHOTO/options) — acknowledge, nothing to store yet.
        if (table && table !== "ATTLOG") return res.status(200).send("OK")

        // Body arrives as raw text (see route: express.text()). Each line = one punch.
        const raw = typeof req.body === "string" ? req.body : ""
        const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
        const punches = lines.map(line => {
            const [pin, datetime, status] = line.split("\t")
            return { userId: pin, time: datetime, status }
        }).filter(p => p.userId && p.time)

        if (punches.length) await processPunches(org, sn, punches)
        return res.status(200).send(`OK: ${punches.length}`)
    } catch (error) {
        res.set("Content-Type", "text/plain")
        return res.status(200).send("OK")
    }
}

// ── Channel 3: EBKN "FkWeb" push protocol (RealTime RS-9W and similar Indian OEM units) ─────
// A third real-world push protocol, distinct from both the generic webhook and ZKTeco ADMS —
// reverse-engineered live against the customer's actual device (2026-08-01), no vendor docs
// available. Quirks that matter if this ever needs debugging:
//   - the device POSTs an absolute-URI target with NO extra path beyond whatever was typed into
//     its "Web Server URL" setting (e.g. "POST http://host:port/fkweb HTTP/1.0") — it echoes that
//     setting back verbatim, which is how dedicated-DB tenants get routed (see route file).
//   - identified by `request_code` / `dev_id` / `trans_id` HTTP HEADERS, not query params.
//   - body is `4-byte LE length prefix + JSON (+ binary fingerprint-template blobs on enrollment
//     pushes)` — never blindly find-the-last-`}`, it lands inside the binary tail on those.
//   - the ack MUST be an EMPTY body with `response_code: OK` as a HEADER. A JSON/text body (the
//     natural Express instinct) makes the device silently retransmit the same event forever.
//   - `receive_cmd` is a ~3s heartbeat/command-poll — used as the "seen" signal, same role as the
//     ADMS getrequest heartbeat. No command-queue support yet (unlike ADMS's admsCommandQueue).
//   - `io_mode` was observed constant (1) across both an apparent in and out punch during live
//     testing — not trusted as a direction signal, same caution already applied to ZKTeco status 0
//     in normalizeDirection(). Direction is left null so HandleBiometricPunch auto-pairs it.

// Scans for the first `{` and tracks brace/string depth rather than trusting the last `}` in the
// buffer, because enrollment pushes append raw binary template bytes after the JSON.
const extractFkWebJson = (str) => {
    const start = str.indexOf("{")
    if (start === -1) return null
    let depth = 0, inString = false, escaped = false
    for (let i = start; i < str.length; i++) {
        const ch = str[i]
        if (escaped) { escaped = false; continue }
        if (inString) {
            if (ch === "\\") escaped = true
            else if (ch === '"') inString = false
            continue
        }
        if (ch === '"') inString = true
        else if (ch === "{") depth++
        else if (ch === "}") {
            depth--
            if (depth === 0) {
                try { return JSON.parse(str.substring(start, i + 1)) } catch { return null }
            }
        }
    }
    return null
}

// Device sends a compact "YYYYMMDDHHMMSS" wall-clock reading (no separators) — reformat to what
// parsePunchTime (utils/deviceTime.js) expects before handing it to the shared core.
const formatFkWebTimestamp = (raw) => {
    const m = String(raw || "").trim().match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/)
    if (!m) return raw
    const [, y, mo, d, h, mi, se] = m
    return `${y}-${mo}-${d} ${h}:${mi}:${se}`
}

const sendFkWebAck = (res, transId) => {
    const headers = {
        "Content-Type": "application/octet-stream",
        response_code: "OK",
        "Content-Length": "0",
        Connection: "close",
    }
    if (transId) headers.trans_id = transId
    res.writeHead(200, headers)
    res.end()
}

// POST /fkweb (or /fkweb/:tenantCode for dedicated tenants) — every request_code lands here;
// dispatch is by header, not path. Body arrives as a raw Buffer (see route: express.raw()).
export const HandleFkWebPush = async (req, res) => {
    const requestCode = req.headers["request_code"]
    const devId = req.headers["dev_id"]
    const transId = req.headers["trans_id"] || null

    if (!requestCode) return res.status(404).end()

    try {
        const org = await findOrgByDeviceSerial(devId)
        if (org) {
            if (requestCode === "realtime_glog") {
                const raw = Buffer.isBuffer(req.body) ? req.body.toString("latin1") : ""
                const parsed = extractFkWebJson(raw)
                if (parsed?.user_id) {
                    const results = await processPunches(org, devId, [{
                        userId: parsed.user_id,
                        time: formatFkWebTimestamp(parsed.io_time),
                    }])
                    console.log(`[FkWeb] glog dev_id=${devId} org=${org._id} userId=${parsed.user_id} io_time=${parsed.io_time} ->`, results)
                } else {
                    console.warn(`[FkWeb] glog dev_id=${devId} could not parse user_id from body`, raw?.slice(0, 300))
                }
            } else {
                // receive_cmd (heartbeat), realtime_enroll_data, send_cmd_result, anything else —
                // nothing to persist, just mark the device seen so it shows Online in the monitor.
                await markDeviceSeenBySerial(org, devId)
            }
        } else {
            console.warn(`[FkWeb] request_code=${requestCode} dev_id=${devId} — no org registered for this device serial`)
        }
    } catch (err) {
        console.error(`[FkWeb] handler error dev_id=${devId} request_code=${requestCode}:`, err)
        /* never skip the ack — the device retransmits forever on anything but a clean one */
    }

    return sendFkWebAck(res, transId)
}

// ── Admin: regenerate the per-org webhook device key ────────────────────────
// POST /api/v1/biometric/admin/regenerate-key  { organizationID }
export const HandleRegenerateDeviceKey = async (req, res) => {
    try {
        const organizationID = req.body?.organizationID || req.query?.organizationID
        if (!organizationID) return res.status(400).json({ success: false, message: "organizationID is required" })

        const org = await Organization.findById(organizationID)
        if (!org) return res.status(404).json({ success: false, message: "Organization not found" })

        // Tenant isolation: an HR may only regenerate keys within their own org subtree.
        if (!(await guardOrgScope(req, res, org._id))) return

        if (!org.biometricConfig) org.biometricConfig = {}
        org.biometricConfig.deviceKey = crypto.randomUUID()
        org.markModified("biometricConfig")
        await org.save()
        Organization.clearCache(org._id)

        // No oldData/newData — the key itself must never land in the audit trail.
        logAction(req, "UPDATE", "Biometric", org._id, "Organization", {}, {}, `Biometric device key regenerated for ${org.name}`, { organizationID: org._id })

        return res.status(200).json({ success: true, deviceKey: org.biometricConfig.deviceKey })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || "Server error" })
    }
}

// ── Admin: registered devices + health (device monitor) ─────────────────────
// GET /api/v1/biometric/admin/devices?organizationID=..
export const HandleGetBiometricDevices = async (req, res) => {
    try {
        const organizationID = req.query?.organizationID
        // Online = a punch/heartbeat seen within the last 15 minutes.
        const ONLINE_MS = 15 * 60 * 1000
        const now = Date.now()
        const mapDevices = (bio) => (bio.devices || []).map(d => ({
            serial: d.serial, name: d.name, location: d.location,
            lat: d.lat, lng: d.lng, lastSeenAt: d.lastSeenAt,
            online: d.lastSeenAt ? (now - new Date(d.lastSeenAt).getTime() < ONLINE_MS) : false,
        }))

        if (organizationID) {
            if (!(await guardOrgScope(req, res, organizationID))) return

            const org = await Organization.findById(organizationID).select("name biometricConfig").lean()
            if (!org) return res.status(404).json({ success: false, message: "Organization not found" })

            const bio = org.biometricConfig || {}
            return res.status(200).json({
                success: true,
                enabled: !!bio.enabled,
                protocol: bio.protocol || "Webhook",
                // Same shape as the "All Organizations" branch below (organizationID/Name on
                // every row) so the frontend's Organization column works in both views.
                devices: mapDevices(bio).map(d => ({ ...d, organizationID: String(org._id), organizationName: org.name })),
            })
        }

        // No organizationID → "All Organizations": aggregate every org in the caller's
        // scope (unrestricted cross-tenant for Admin, own tree ∪ grant for HR) that has
        // biometric integration on, tagging each device with the org it belongs to.
        const orgIds = await resolveListOrgIds(req, null)
        const filter = { "biometricConfig.enabled": true, ...(orgIds ? { _id: { $in: orgIds } } : {}) }
        const orgs = await Organization.find(filter).select("name biometricConfig").lean()

        const devices = orgs.flatMap(org => mapDevices(org.biometricConfig || {})
            .map(d => ({ ...d, organizationID: String(org._id), organizationName: org.name })))
        const protocols = new Set(orgs.map(o => o.biometricConfig?.protocol || "Webhook"))

        return res.status(200).json({
            success: true,
            enabled: orgs.length > 0,
            protocol: protocols.size === 1 ? [...protocols][0] : "Mixed",
            devices,
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || "Server error" })
    }
}

// ── Admin: push employee id↔name mappings to an ADMS device (user-sync) ──────
// POST /api/v1/biometric/admin/sync-users  { organizationID, serial }
// NOTE: only names/PINs are pushed — fingerprint/face templates are enrolled ON the device.
export const HandleSyncUsersToDevice = async (req, res) => {
    try {
        const { organizationID, serial } = req.body || {}
        if (!organizationID || !serial) return res.status(400).json({ success: false, message: "organizationID and serial are required" })
        if (!(await guardOrgScope(req, res, organizationID))) return

        const org = await Organization.findById(organizationID).select("biometricConfig").lean()
        const known = (org?.biometricConfig?.devices || []).some(d => d.serial === serial)
        if (!known) return res.status(404).json({ success: false, message: "Device serial not registered for this organization" })

        // Every active employee with a device id (biometricId, else empCode) — group employees who
        // may punch here are included when cross-org punching is allowed.
        const orgIds = org?.biometricConfig?.allowGroupPunch ? await fetchEntireTreeIds(organizationID) : [organizationID]
        const employees = await Employee.find({ organizationID: { $in: orgIds }, status: "Active" })
            .select("firstname lastname empCode biometricId").lean()

        const queued = enqueueUserSync(serial, employees)
        logAction(req, "UPDATE", "Biometric", null, "Organization", {}, {}, `Queued ${queued} user(s) to sync to device ${serial}`, { organizationID })

        return res.status(200).json({
            success: true,
            message: `Queued ${queued} user(s) to sync to ${serial}. The device will pull them on its next check-in.`,
            queued,
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || "Server error" })
    }
}

// ── Admin: recent biometric punches (device monitor) ────────────────────────
// GET /api/v1/biometric/admin/recent?organizationID=..&days=1
export const HandleGetRecentPunches = async (req, res) => {
    try {
        const organizationID = req.query?.organizationID
        let siteIds = null // null = no restriction (Admin, "All Organizations")

        if (organizationID) {
            // Tenant isolation: only view devices/punches within the caller's own org subtree.
            if (!(await guardOrgScope(req, res, organizationID))) return
            siteIds = new Set([String(organizationID)])
        } else {
            const orgIds = await resolveListOrgIds(req, null)
            siteIds = orgIds ? new Set(orgIds.map(String)) : null
        }

        const days = Math.min(parseInt(req.query.days, 10) || 1, 31)
        const since = new Date()
        since.setUTCHours(0, 0, 0, 0)
        since.setUTCDate(since.getUTCDate() - (days - 1))

        const orgFilter = organizationID
            ? { $or: [{ organizationID }, { "logs.sourceOrganizationID": organizationID }] }
            : siteIds
                ? { $or: [{ organizationID: { $in: [...siteIds] } }, { "logs.sourceOrganizationID": { $in: [...siteIds] } }] }
                : {}

        const docs = await Attendance.find({
            date: { $gte: since },
            "logs.checkInSource": "Biometric",
            ...orgFilter,
        })
            .populate("employee", "firstname lastname empCode biometricId")
            .lean()

        const orgNameById = organizationID ? null : await (async () => {
            const filter = siteIds ? { _id: { $in: [...siteIds] } } : {}
            const orgs = await Organization.find(filter).select("name").lean()
            return Object.fromEntries(orgs.map(o => [String(o._id), o.name]))
        })()

        const punches = []
        for (const doc of docs) {
            for (const log of (doc.logs || [])) {
                if (log.checkInSource !== "Biometric") continue
                const site = log.sourceOrganizationID?.toString() || doc.organizationID?.toString()
                if (organizationID && site !== String(organizationID)) continue
                if (!organizationID && siteIds && !siteIds.has(site)) continue
                punches.push({
                    employee: doc.employee,
                    date: doc.date,
                    checkIn: log.checkIn,
                    checkOut: log.checkOut,
                    device: log.device,
                    locationName: log.locationName,
                    verificationStatus: log.verificationStatus,
                    crossOrg: !!log.sourceOrganizationID,
                    ...(orgNameById ? { organizationID: site, organizationName: orgNameById[site] } : {}),
                })
            }
        }
        punches.sort((a, b) => new Date(b.checkIn) - new Date(a.checkIn))
        return res.status(200).json({ success: true, count: punches.length, punches })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || "Server error" })
    }
}
