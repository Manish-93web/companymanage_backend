import multer from 'multer';
import path from 'path';

const storage = multer.memoryStorage();

const fileFilter = (req, file, cb) => {
    const allowedMimes = [
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // .xlsx
        'application/vnd.ms-excel', // .xls
        'text/csv' // .csv
    ];

    if (allowedMimes.includes(file.mimetype)) {
        cb(null, true);
    } else {
        cb(new Error('Invalid file type. Only Excel files (.xlsx, .xls) and CSV files are allowed.'), false);
    }
};

export const upload = multer({
    storage: storage,
    fileFilter: fileFilter,
    limits: {
        fileSize: 10 * 1024 * 1024 // 10MB limit
    }
});

// ─────────────────────────────────────────────────────────────────────────────
//  All document/image uploads below use memoryStorage — the controller persists
//  the buffer via utils/fileStore.js (Azure Blob in prod, local disk fallback).
//  Each multer instance keeps its own MIME/extension filter and size limit.
// ─────────────────────────────────────────────────────────────────────────────

// ── Resume upload (Recruitment / public career portal) ──────────────────────
const resumeFileFilter = (req, file, cb) => {
    const allowedMimes = [
        'application/pdf',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/msword',
    ];
    const allowedExts = ['.pdf', '.docx', '.doc'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowedMimes.includes(file.mimetype) && allowedExts.includes(ext)) {
        cb(null, true);
    } else {
        cb(new Error('Invalid file type. Only PDF and Word documents (.pdf, .docx, .doc) are allowed.'), false);
    }
};

export const resumeUpload = multer({
    storage: multer.memoryStorage(),
    fileFilter: resumeFileFilter,
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
});

// ── Form 16 Part A upload (TRACES PDF) ──────────────────────────────────────
const form16FileFilter = (req, file, cb) => {
    if (file.mimetype === 'application/pdf' && path.extname(file.originalname).toLowerCase() === '.pdf') {
        cb(null, true);
    } else {
        cb(new Error('Only PDF files are accepted for Form 16 Part A upload.'), false);
    }
};

export const form16Upload = multer({
    storage: multer.memoryStorage(),
    fileFilter: form16FileFilter,
    limits: { fileSize: 20 * 1024 * 1024 }, // 20MB (TRACES PDFs can be large for bulk)
});

// ── Investment Declaration proof documents ────────────────────────────────────
// Persisted at <category=tax-proofs>/<subpath=declarationId>/<file>. Accepted:
// PDF, JPG, JPEG, PNG — 10 MB max.
const proofDocFilter = (req, file, cb) => {
    const allowedMimes = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png'];
    const allowedExts  = ['.pdf', '.jpg', '.jpeg', '.png'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowedMimes.includes(file.mimetype) && allowedExts.includes(ext)) {
        cb(null, true);
    } else {
        cb(new Error('Only PDF and image files (JPG, PNG) are accepted for investment proofs.'), false);
    }
};

export const proofDocUpload = multer({
    storage: multer.memoryStorage(),
    fileFilter: proofDocFilter,
    limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
});

// ── Employee document upload (KYC / education / experience — Employee Master) ──
// Persisted at <category=employee-docs>/<subpath=employeeId>/<file>. Accepted:
// PDF, JPG, JPEG, PNG, DOC, DOCX — 10 MB max. Served ONLY via /api/v1/secure-file.
const employeeDocFilter = (req, file, cb) => {
    const allowedMimes = [
        'application/pdf', 'image/jpeg', 'image/jpg', 'image/png',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ];
    const allowedExts = ['.pdf', '.jpg', '.jpeg', '.png', '.doc', '.docx'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowedMimes.includes(file.mimetype) && allowedExts.includes(ext)) {
        cb(null, true);
    } else {
        cb(new Error('Only PDF, image (JPG, PNG) and Word (.doc, .docx) files are accepted for employee documents.'), false);
    }
};

export const employeeDocUpload = multer({
    storage: multer.memoryStorage(),
    fileFilter: employeeDocFilter,
    limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
});

// ── Issued-letter PDF materialization ───────────────────────────────────────
// The browser rasterizes an already-issued letter and POSTs the PDF back
// (POST /api/v1/letter/:letterID/attach, plan §6). Persisted at
// <category=letters>/<subpath=organizationId>/<refNo>.pdf and served ONLY via
// /api/v1/secure-file.
//
// PDF ONLY, deliberately: this file becomes the stored copy of a legal document and is
// filed into the employee's vault, so accepting an image or a Word file here would let a
// materialization request replace a letter of record with arbitrary content.
const letterPdfFilter = (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (file.mimetype === 'application/pdf' && (ext === '.pdf' || ext === '')) {
        cb(null, true);
    } else {
        // `status` so the global error handler reports 415 rather than 500. A rejected file
        // type is the caller's problem to fix, and a 500 tells them nothing about which.
        const err = new Error('Only a PDF can be attached to an issued letter.');
        err.status = 415;
        cb(err, false);
    }
};

export const letterPdfUpload = multer({
    storage: multer.memoryStorage(),
    // 15 MB. Kept as-is rather than raised: with the server-side vector renderer
    // (services/LetterPdf.service.js) a letter is ~30 KB, so anything approaching this cap
    // is a browser-rasterized upload from an old client, and raising the ceiling would just
    // put 40 MB images of legal documents into blob storage.
    //
    // ⚠️ Exceeding it used to surface as a bare **500**: multer's LIMIT_FILE_SIZE error
    // carries no `status`, so index.js's `err.status || 500` fell through, and in dev the
    // body read "File too large". That is now translated to a 413 — see the MulterError
    // branch in index.js.
    limits: { fileSize: 15 * 1024 * 1024 },
});

// ── Profile photo upload ────────────────────────────────────────────────────
// Images only (JPG/PNG/WEBP/GIF), 5 MB cap. Persisted to blob category
// "profile-photos" by the controller via utils/fileStore.saveFile.
const imageFilter = (req, file, cb) => {
    const allowedMimes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif'];
    const allowedExts = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowedMimes.includes(file.mimetype) && allowedExts.includes(ext)) cb(null, true);
    else cb(new Error('Only JPG, PNG, WEBP or GIF images are accepted.'), false);
};

export const imageUpload = multer({
    storage: multer.memoryStorage(),
    fileFilter: imageFilter,
    limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
});

// ── Form 16 TRACES bulk ZIP upload ──────────────────────────────────────────
// Memory storage — zip is extracted in-controller; individual PDFs saved there.
const form16ZipFilter = (req, file, cb) => {
    const mime = file.mimetype;
    const ext  = path.extname(file.originalname).toLowerCase();
    const ok   = (mime === 'application/zip' || mime === 'application/x-zip-compressed' || mime === 'application/octet-stream') && ext === '.zip';
    if (ok) cb(null, true);
    else cb(new Error('Only ZIP files are accepted for bulk TRACES Part A upload.'), false);
};

export const form16ZipUpload = multer({
    storage: multer.memoryStorage(),
    fileFilter: form16ZipFilter,
    limits: { fileSize: 100 * 1024 * 1024 }, // 100MB — TRACES zips can be large
});
