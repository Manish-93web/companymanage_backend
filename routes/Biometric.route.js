import express from "express"
import {
    HandleBiometricIngest,
    HandleRegenerateDeviceKey,
    HandleGetRecentPunches,
    HandleGetBiometricDevices,
    HandleSyncUsersToDevice,
    HandleAdmsGetRequest,
    HandleAdmsCdata,
    HandleAdmsDeviceCmd,
    HandleFkWebPush,
} from "../controllers/Biometric.controller.js"
import { VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js"
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value
// ("Employee", a custom designation, ...), which NEVER matches the fixed "HR-*" strings.
// authorizeOrRole keeps every legacy role working AND admits any RBAC role holding the key.
import { authorizeOrRole } from "../middlewares/authorizePermission.js";
import { TenantRegistry } from "../models/TenantRegistry.model.js"
import { getTenantConnByDbName } from "../utils/tenantConnections.js"
import { runWithTenant } from "../utils/tenantContext.js"

// ── /api/v1/biometric ────────────────────────────────────────────────────────
const router = express.Router()

// Public device/gateway webhook — authenticated by X-Device-Key inside the controller.
router.post("/ingest", HandleBiometricIngest)

// Admin/HR management (JWT-protected).
router.post(
    "/admin/regenerate-key",
    VerifyHRorAdminToken,
    authorizeOrRole("ATTENDANCE_VIEW", "HR-HR", "HR-Admin", "Admin"),
    HandleRegenerateDeviceKey
)
router.get(
    "/admin/recent",
    VerifyHRorAdminToken,
    authorizeOrRole("ATTENDANCE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"),
    HandleGetRecentPunches
)
router.get(
    "/admin/devices",
    VerifyHRorAdminToken,
    authorizeOrRole("ATTENDANCE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"),
    HandleGetBiometricDevices
)
router.post(
    "/admin/sync-users",
    VerifyHRorAdminToken,
    authorizeOrRole("ATTENDANCE_VIEW", "HR-HR", "HR-Admin", "Admin"),
    HandleSyncUsersToDevice
)

export default router

// ── /iclock (native ZKTeco/eSSL ADMS push) ──────────────────────────────────
// Devices POST raw tab-delimited text; parse any content-type as text. Public — the device
// is authenticated by its registered serial number (SN) inside the controller.
//
// Dedicated-DB tenants: an ADMS device can only be configured with a server URL (no custom
// headers), so a dedicated tenant points its device at /iclock/<TENANTCODE>/... . The middleware
// below resolves that code to the tenant's DB connection and runs the handler inside it. Shared
// (pooled) tenants use the plain /iclock/... paths and resolve the org by serial in the control DB.
const resolveTenantFromPath = async (req, res, next) => {
    const code = (req.params.tenantCode || "").toString().toUpperCase().trim()
    if (!code) return next()
    try {
        const reg = await TenantRegistry.findOne(
            { tenantCode: code },
            { dbName: 1, clusterUri: 1, isolation: 1, status: 1 }
        ).lean()
        if (reg && reg.isolation === "dedicated" && reg.status !== "suspended") {
            const conn = getTenantConnByDbName(reg.dbName, reg.clusterUri)
            if (conn) return runWithTenant(conn, () => next())
        }
    } catch { /* fall through to control plane */ }
    return next()
}

export const admsRouter = express.Router()
admsRouter.use(express.text({ type: "*/*", limit: "10mb" }))

// Shared / control-plane deployments (no tenant code in the URL).
admsRouter.get("/cdata", HandleAdmsGetRequest)       // init handshake (?options=all)
admsRouter.post("/cdata", HandleAdmsCdata)           // real-time ATTLOG upload
admsRouter.get("/getrequest", HandleAdmsGetRequest)  // command poll / heartbeat (drains commands)
admsRouter.post("/devicecmd", HandleAdmsDeviceCmd)   // device reports command results → ack

// Dedicated-tenant deployments: device server URL is <host>/iclock/<TENANTCODE>.
admsRouter.get("/:tenantCode/cdata", resolveTenantFromPath, HandleAdmsGetRequest)
admsRouter.post("/:tenantCode/cdata", resolveTenantFromPath, HandleAdmsCdata)
admsRouter.get("/:tenantCode/getrequest", resolveTenantFromPath, HandleAdmsGetRequest)
admsRouter.post("/:tenantCode/devicecmd", resolveTenantFromPath, HandleAdmsDeviceCmd)

// ── /fkweb (EBKN "FkWeb" push protocol — RealTime RS-9W and similar) ────────────────────────
// The device echoes its configured "Web Server URL" back verbatim as the request target, so a
// dedicated tenant's device is configured with <host>/fkweb/<TENANTCODE>; shared/pooled tenants
// just use <host>/fkweb. Body is a proprietary binary-prefixed JSON, not text — raw Buffer.
export const fkwebRouter = express.Router()
fkwebRouter.use(express.raw({ type: "*/*", limit: "10mb" }))
fkwebRouter.post("/", HandleFkWebPush)
fkwebRouter.post("/:tenantCode", resolveTenantFromPath, HandleFkWebPush)
