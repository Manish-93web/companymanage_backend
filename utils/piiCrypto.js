// Field-level encryption for sensitive PII (PAN / Aadhaar / bank account number).
//
// Docs/PII_SECURITY_HARDENING_PLAN.md, Workstream A — staged migration. This util is
// deliberately dumb: AES-256-GCM, one random IV per value, no framework magic. It is called
// EXPLICITLY at each write chokepoint (utils/employeeFactory.js's buildEmployeeDoc,
// HandleEmployeeUpdate, HandleUpdateEmployee, HandleBulkUpdateEmployeeFields) rather than via a
// Mongoose hook — the real write paths use findByIdAndUpdate/bulkWrite, which do not fire
// document middleware (pre('save')), and .lean() reads bypass read hooks too. See the plan
// doc's "Correction" note for why transparent hook-based encryption was rejected.
//
// Staged migration: writes ALSO populate a new `<field>Enc` sibling (panNumberEnc,
// aadharNumberEnc, bankAccountNumberEnc) alongside the existing plaintext field, which is left
// completely untouched. Nothing reads the Enc fields yet — that migration happens one consumer
// at a time, later, per the plan doc.

import crypto from 'crypto'

const ALGORITHM = 'aes-256-gcm'
const IV_LENGTH = 12 // bytes, standard for GCM

let cachedKey = null
let warnedMissingKey = false

// Accepts PII_ENCRYPTION_KEY as base64 (44 chars) or hex (64 chars) — either decodes to 32
// bytes. Returns null (not a throw) when unset/malformed so callers can skip encryption on an
// environment that hasn't provisioned the key yet, rather than blocking employee create/update
// entirely. isConfigured() lets a caller warn once instead of silently no-op-ing forever.
const resolveKey = () => {
    if (cachedKey) return cachedKey
    const raw = process.env.PII_ENCRYPTION_KEY
    if (!raw) return null
    try {
        const buf = raw.length === 64 ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64')
        if (buf.length !== 32) return null
        cachedKey = buf
        return cachedKey
    } catch {
        return null
    }
}

export const isPiiCryptoConfigured = () => !!resolveKey()

const warnOnceIfUnconfigured = () => {
    if (warnedMissingKey || resolveKey()) return
    warnedMissingKey = true
    console.warn(
        '[piiCrypto] PII_ENCRYPTION_KEY is not set (or not a valid 32-byte base64/hex value) — ' +
        'panNumberEnc/aadharNumberEnc/bankAccountNumberEnc will NOT be populated on writes until ' +
        'this is configured. Existing plaintext fields are unaffected. See Docs/PII_SECURITY_HARDENING_PLAN.md.'
    )
}

// Returns the "iv:authTag:ciphertext" string (all hex), or null if the key isn't configured or
// the value is empty (empty/undefined plaintext is not worth encrypting — stays unset).
export const encryptPii = (plaintext) => {
    const value = plaintext == null ? '' : String(plaintext).trim()
    if (!value) return null
    const key = resolveKey()
    if (!key) { warnOnceIfUnconfigured(); return null }

    const iv = crypto.randomBytes(IV_LENGTH)
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv)
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    const authTag = cipher.getAuthTag()
    return `${iv.toString('hex')}:${authTag.toString('hex')}:${ciphertext.toString('hex')}`
}

// Returns the decrypted plaintext, or null if the blob is empty/malformed/undecryptable (wrong
// key, tampered value) — callers must treat null as "value unavailable", never as "empty on
// purpose" (that's what an empty plaintext field already means).
export const decryptPii = (blob) => {
    if (!blob || typeof blob !== 'string') return null
    const key = resolveKey()
    if (!key) return null

    const parts = blob.split(':')
    if (parts.length !== 3) return null
    const [ivHex, authTagHex, ciphertextHex] = parts
    try {
        const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, 'hex'))
        decipher.setAuthTag(Buffer.from(authTagHex, 'hex'))
        const plaintext = Buffer.concat([decipher.update(Buffer.from(ciphertextHex, 'hex')), decipher.final()])
        return plaintext.toString('utf8')
    } catch {
        return null
    }
}

// The three fields in scope for this workstream, and their ciphertext sibling field names —
// single source of truth so every write chokepoint stays in sync with the same mapping.
export const PII_ENCRYPTED_FIELD_MAP = {
    panNumber: 'panNumberEnc',
    aadharNumber: 'aadharNumberEnc',
    bankAccountNumber: 'bankAccountNumberEnc',
    ifscCode: 'ifscCodeEnc',
}

// Given a plain object that may contain one or more of PII_ENCRYPTED_FIELD_MAP's plaintext
// keys, returns an object with the corresponding `<field>Enc` keys set — only for keys actually
// present in `source`, so a partial update (e.g. only bankAccountNumber changing) never touches
// the other two. A present-but-empty plaintext value (the field being cleared) clears the
// mirror too, rather than leaving a stale encrypted value behind once the plaintext no longer
// has anything to show for it. Never mutates `source`.
export const buildPiiEncMirror = (source) => {
    const mirror = {}
    for (const [plainField, encField] of Object.entries(PII_ENCRYPTED_FIELD_MAP)) {
        if (!(plainField in source)) continue
        const value = source[plainField]
        if (value == null || String(value).trim() === '') {
            mirror[encField] = ''
            continue
        }
        const enc = encryptPii(value)
        if (enc) mirror[encField] = enc
    }
    return mirror
}

// dependents[].aadhaarNumber (Docs/PII_SECURITY_HARDENING_PLAN.md step 7) — a family member's/
// nominee's Aadhaar, a different shape than the flat fields above (per-element, not per-object),
// so it gets its own helper rather than forcing it into PII_ENCRYPTED_FIELD_MAP. Given an array of
// dependent subdocuments, returns a NEW array with each element's `aadhaarNumberEnc` derived from
// ITS OWN `aadhaarNumber` — never trusts a client-supplied aadhaarNumberEnc (always stripped and
// recomputed, same hardening as the top-level *Enc fields getting blocked from direct injection).
// Never mutates the input array or its elements.
export const buildDependentsPiiEncMirror = (dependents) => {
    if (!Array.isArray(dependents)) return dependents
    return dependents.map(dep => {
        if (dep == null || typeof dep !== 'object') return dep
        const { aadhaarNumberEnc: _ignoredIncomingEnc, ...rest } = dep
        const value = rest.aadhaarNumber
        if (value == null || String(value).trim() === '') {
            return { ...rest, aadhaarNumberEnc: '' }
        }
        const enc = encryptPii(value)
        return enc ? { ...rest, aadhaarNumberEnc: enc } : rest
    })
}
