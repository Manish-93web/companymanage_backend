import dayjs from "dayjs"
import utc from "dayjs/plugin/utc.js"
import timezone from "dayjs/plugin/timezone.js"

dayjs.extend(utc)
dayjs.extend(timezone)

// A timestamp string that already carries an explicit zone (trailing Z, or a ±HH:MM / ±HHMM
// offset) is unambiguous — parse it as-is. Everything else is a "naive" wall-clock reading.
const HAS_EXPLICIT_ZONE = /(?:z|[+-]\d{2}:?\d{2})$/i

/**
 * Parse a biometric-device punch timestamp into a correct absolute Date.
 *
 * Biometric machines (esp. the native ADMS format `YYYY-MM-DD HH:mm:ss`) send a **naive**
 * wall-clock time with NO timezone. `new Date("2026-07-13 09:02:11")` would silently assume the
 * SERVER's timezone — so if the server runs in UTC and the device is in IST, every punch lands
 * 5.5h off. We therefore interpret a naive reading in the ORGANISATION's timezone (the physical
 * location of the device), then convert to a proper UTC Date.
 *
 * Gateways that send full ISO-8601 with an offset (e.g. `2026-07-13T09:02:11+05:30`) are trusted
 * as-is. A missing/blank timestamp falls back to "now".
 *
 * @param {string|number|Date|null} raw   The device-supplied timestamp.
 * @param {string} orgTimezone            IANA zone for the device's org, e.g. "Asia/Kolkata".
 * @returns {Date|null}                    Absolute Date, or null when raw is unparseable.
 */
export const parsePunchTime = (raw, orgTimezone = "Asia/Kolkata") => {
    if (raw == null || raw === "") return new Date()
    if (raw instanceof Date) return isNaN(raw.getTime()) ? null : raw

    const str = String(raw).trim()

    // Already zoned (ISO with Z or ±offset) — unambiguous, trust it.
    if (HAS_EXPLICIT_ZONE.test(str)) {
        const d = new Date(str)
        return isNaN(d.getTime()) ? null : d
    }

    // Naive wall-clock → interpret in the org's timezone. dayjs.tz handles both
    // "YYYY-MM-DD HH:mm:ss" (ADMS) and "YYYY-MM-DDTHH:mm:ss" (offset-less ISO).
    // NOTE: dayjs.tz THROWS ("Invalid time value") on wholly unparseable input, so guard it.
    const tz = orgTimezone || "Asia/Kolkata"
    try {
        let d = dayjs.tz(str, tz)
        if (!d.isValid()) d = dayjs.tz(str.replace("T", " "), tz)   // be forgiving of the 'T' separator
        if (d.isValid()) return d.toDate()
    } catch { /* fall through to the engine parse below */ }

    // Last resort: let the JS engine try (accepts many odd formats), else give up.
    const fallback = new Date(str)
    return isNaN(fallback.getTime()) ? null : fallback
}
