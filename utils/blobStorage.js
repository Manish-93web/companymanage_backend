// ─────────────────────────────────────────────────────────────────────────────
//  blobStorage.js  —  low-level Azure Blob Storage client (images & documents)
// ─────────────────────────────────────────────────────────────────────────────
//  Thin wrapper over @azure/storage-blob. Reads AZURE_STORAGE_CONNECTION_STRING
//  and AZURE_BLOB_CONTAINER from the environment. Everything is lazy so the module
//  is safe to import even when Azure is not configured (dev / self-hosted).
//
//  Two credential modes are supported transparently:
//    • AccountKey=…   → can MINT short-lived per-file SAS download URLs (preferred).
//    • SharedAccessSignature=…  (account SAS) → upload/download/delete work, but SAS
//      minting is NOT possible (a SAS can't sign another SAS). Callers fall back to
//      streaming the file through the authenticated backend proxy.
//
//  Prefer the higher-level utils/fileStore.js in controllers — it adds tenant
//  namespacing and a local-disk fallback. Import this module directly only for
//  raw blob operations.
// ─────────────────────────────────────────────────────────────────────────────
import {
    BlobServiceClient,
    StorageSharedKeyCredential,
    BlobSASPermissions,
    generateBlobSASQueryParameters,
} from "@azure/storage-blob";

const CONN = process.env.AZURE_STORAGE_CONNECTION_STRING || "";
const CONTAINER = process.env.AZURE_BLOB_CONTAINER || "hrmsdocs";

/** True when a connection string is configured (Azure is the active backend). */
export const isConfigured = () => !!CONN;

// ── Parse the connection string into a { KEY: value } map ────────────────────
// Values may themselves contain '=' (e.g. base64 AccountKey, SAS sig), so we only
// split on the FIRST '='. Parts are ';'-separated; SAS uses '&' internally so this
// is safe.
const parseConn = (conn) => {
    const map = {};
    for (const part of conn.split(";")) {
        const i = part.indexOf("=");
        if (i === -1) continue;
        const k = part.slice(0, i).trim();
        const v = part.slice(i + 1).trim();
        if (k) map[k] = v;
    }
    return map;
};

// ── Lazy singletons ──────────────────────────────────────────────────────────
let _service = null;
let _container = null;
let _sharedKey = null; // StorageSharedKeyCredential when AccountKey is available
let _sharedKeyResolved = false;

const getService = () => {
    if (!CONN) throw new Error("Azure Blob Storage is not configured (AZURE_STORAGE_CONNECTION_STRING missing).");
    if (!_service) _service = BlobServiceClient.fromConnectionString(CONN);
    return _service;
};

/** Cached ContainerClient for AZURE_BLOB_CONTAINER. */
export const getContainerClient = () => {
    if (!_container) _container = getService().getContainerClient(CONTAINER);
    return _container;
};

// Resolve a StorageSharedKeyCredential (account key) if the conn string carries one.
const getSharedKey = () => {
    if (_sharedKeyResolved) return _sharedKey;
    _sharedKeyResolved = true;
    try {
        const m = parseConn(CONN);
        if (m.AccountName && m.AccountKey) {
            _sharedKey = new StorageSharedKeyCredential(m.AccountName, m.AccountKey);
        }
    } catch {
        _sharedKey = null;
    }
    return _sharedKey;
};

/** True when short-lived per-file SAS URLs can be minted (AccountKey present). */
export const canMintSas = () => isConfigured() && !!getSharedKey();

// ── Operations ───────────────────────────────────────────────────────────────

/**
 * Upload a Buffer to `key`, overwriting if it exists.
 * @returns {Promise<string>} the blob key (unchanged).
 */
export const uploadBuffer = async (key, buffer, contentType) => {
    const block = getContainerClient().getBlockBlobClient(key);
    await block.uploadData(buffer, {
        blobHTTPHeaders: contentType ? { blobContentType: contentType } : undefined,
    });
    return key;
};

/**
 * Open a blob for reading (used by the authenticated proxy).
 * @returns {Promise<{stream: NodeJS.ReadableStream, contentType: string, contentLength: number}>}
 */
export const downloadStream = async (key) => {
    const blob = getContainerClient().getBlobClient(key);
    const dl = await blob.download();
    return {
        stream: dl.readableStreamBody,
        contentType: dl.contentType || "application/octet-stream",
        contentLength: dl.contentLength || 0,
    };
};

/** Delete a blob; resolves quietly whether or not it existed. */
export const deleteBlob = async (key) => {
    await getContainerClient().getBlobClient(key).deleteIfExists();
};

/** True if the blob exists. */
export const blobExists = async (key) => getContainerClient().getBlobClient(key).exists();

/**
 * Mint a short-lived read-only SAS download URL for `key`.
 * Requires AccountKey (see canMintSas). Returns null when minting is unavailable.
 * @param {string} key
 * @param {{minutes?: number, contentDisposition?: string, expiresAt?: Date}} [opts]
 * @returns {string|null}
 */
export const getReadSasUrl = (key, opts = {}) => {
    const cred = getSharedKey();
    if (!cred) return null;
    const blob = getContainerClient().getBlobClient(key);
    // Caller must pass an explicit expiry — Date.now() is unavailable in some
    // sandboxes, but plain server runtime has it. Default: 10 minutes out.
    const expiresOn = opts.expiresAt || new Date(Date.now() + (opts.minutes || 10) * 60 * 1000);
    const sas = generateBlobSASQueryParameters(
        {
            containerName: CONTAINER,
            blobName: key,
            permissions: BlobSASPermissions.parse("r"),
            expiresOn,
            contentDisposition: opts.contentDisposition,
        },
        cred
    ).toString();
    return `${blob.url}?${sas}`;
};

export const CONTAINER_NAME = CONTAINER;
