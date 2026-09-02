// ─────────────────────────────────────────────────────────────────────────────
//  ADMS command queue  —  server → device commands for the ZKTeco/eSSL push protocol
// ─────────────────────────────────────────────────────────────────────────────
//  Devices poll GET /iclock/getrequest?SN=<serial>. The server answers with a list of
//  `C:<id>:<command>` lines; the device runs them and reports back on POST /iclock/devicecmd.
//
//  We use it for two things:
//   • Time-sync  — push the org-local clock so device timestamps never drift (auto, periodic).
//   • User-sync  — push {PIN, Name} so the device shows employee names. (NOTE: fingerprint/face
//                  TEMPLATES are captured on the device and cannot be pushed from HRMS — only the
//                  id↔name mapping is synced here.)
//
//  Queue is in-memory (single-process server). Commands are drained within seconds of being
//  queued, and time-sync re-arms itself, so nothing important is lost across a restart.
//  Keyed by device serial.
// ─────────────────────────────────────────────────────────────────────────────
import dayjs from "dayjs"
import utc from "dayjs/plugin/utc.js"
import timezone from "dayjs/plugin/timezone.js"

dayjs.extend(utc)
dayjs.extend(timezone)

const TIME_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000  // re-sync the device clock every 6 hours

const queues = new Map()   // serial → { commands: string[], lastTimeSyncMs: number }
let cmdSeq = 1

const bucket = (serial) => {
    let b = queues.get(serial)
    if (!b) { b = { commands: [], lastTimeSyncMs: 0 }; queues.set(serial, b) }
    return b
}

// ZKTeco push-protocol datetime encoding (org-local wall clock → single integer).
export const encodeZkDateTime = (date, orgTimezone = "Asia/Kolkata") => {
    const d = dayjs(date).tz(orgTimezone || "Asia/Kolkata")
    const Y = d.year(), M = d.month() + 1, D = d.date()
    const h = d.hour(), m = d.minute(), s = d.second()
    return (((Y - 2000) * 12 * 31 + (M - 1) * 31 + (D - 1)) * 86400) + (h * 3600) + (m * 60) + s
}

// Queue an arbitrary command for a device (returns the command id used).
export const enqueueCommand = (serial, command) => {
    const id = cmdSeq++
    bucket(serial).commands.push(`C:${id}:${command}`)
    return id
}

// Queue {PIN, Name} pushes for a set of employees so the device displays their names.
// employees: [{ biometricId|empCode, firstname, lastname }]
export const enqueueUserSync = (serial, employees = []) => {
    let n = 0
    for (const e of employees) {
        const pin = (e.biometricId || e.empCode || "").toString().trim()
        if (!pin) continue
        const name = `${e.firstname || ""}${e.lastname ? " " + e.lastname : ""}`.trim().slice(0, 24)
        enqueueCommand(serial, `DATA UPDATE USERINFO PIN=${pin}\tName=${name}\tPri=0\tPasswd=\tCard=\tGrp=1`)
        n++
    }
    return n
}

// Called on every getrequest poll: arms a time-sync command if the device hasn't been synced
// recently, then returns ALL pending commands (and clears the queue). Empty array → device idle.
export const drainCommandsForPoll = (serial, orgTimezone) => {
    const b = bucket(serial)
    const now = Date.now()
    if (now - b.lastTimeSyncMs > TIME_SYNC_INTERVAL_MS) {
        b.lastTimeSyncMs = now
        enqueueCommand(serial, `SET OPTIONS DateTime=${encodeZkDateTime(new Date(), orgTimezone)}`)
    }
    const out = b.commands
    b.commands = []
    return out
}
