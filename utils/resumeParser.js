// ─────────────────────────────────────────────────────────────────────────────
//  Resume parser — extracts structured fields from a PDF/DOCX resume buffer.
//  Ported from RecruitHub (regex-based). Phase 4 layers an AI extractor + JD-match
//  on top via utils/aiResume.js; this stays as the no-API fallback.
//  Note: RecruitHub's hardcoded "beauty/wellness" skills list was intentionally
//  dropped — skill/JD matching is the AI layer's job, not a brittle keyword list.
// ─────────────────────────────────────────────────────────────────────────────
// Import the lib directly — pdf-parse's index.js runs debug code (reads a sample
// PDF) at import time under ESM, which throws ENOENT. The lib entry skips that.
import pdfParse from 'pdf-parse/lib/pdf-parse.js';
import mammoth from 'mammoth';

const PDF_MIME = 'application/pdf';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const DOC_MIME = 'application/msword';

export const ALLOWED_RESUME_MIME = {
    [PDF_MIME]: '.pdf',
    [DOC_MIME]: '.doc',
    [DOCX_MIME]: '.docx',
};

/** Extract raw text from a resume buffer based on mimetype. */
const extractText = async (buffer, mimetype) => {
    if (mimetype === PDF_MIME) {
        const data = await pdfParse(buffer);
        return data.text || '';
    }
    if (mimetype === DOCX_MIME || mimetype === DOC_MIME) {
        const result = await mammoth.extractRawText({ buffer });
        return result.value || '';
    }
    // Unknown — try PDF then DOCX
    try { return (await pdfParse(buffer)).text || ''; }
    catch { return (await mammoth.extractRawText({ buffer })).value || ''; }
};

/** Heuristic structured extraction from resume text. */
const extractFields = (text) => {
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);

    // Name — first line that looks like a 2–4 word human name
    let fullName = '';
    if (lines.length && /^[A-Za-z][A-Za-z\s.\-]{1,49}$/.test(lines[0]) && lines[0].split(/\s+/).length <= 4) {
        fullName = lines[0];
    }

    const emailMatch = text.match(/([a-zA-Z0-9._%-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
    const email = emailMatch ? emailMatch[0].toLowerCase() : '';

    const phoneMatch = text.match(/(\+?91[\s-]?)?[6-9]\d{9}/);
    const mobile = phoneMatch ? phoneMatch[0].replace(/[\s-]/g, '') : '';

    const expMatch = text.match(/(\d+(?:\.\d+)?)\s*\+?\s*(years?|yrs?)\s*(of\s*)?(experience)?/i);
    const experience = expMatch ? expMatch[0].trim() : '';

    let qualification = '';
    const qualKeywords = ['bachelor', 'master', 'b.tech', 'btech', 'm.tech', 'mtech', 'mba', 'b.sc', 'bsc', 'm.sc', 'msc', 'b.com', 'bca', 'mca', 'diploma', 'ph.d', 'phd'];
    const lower = text.toLowerCase();
    for (const k of qualKeywords) {
        if (lower.includes(k)) {
            const m = text.match(new RegExp(`([^\\n]*${k.replace('.', '\\.')}[^\\n]*)`, 'i'));
            if (m) { qualification = m[1].trim().slice(0, 120); break; }
        }
    }

    return { fullName, email, mobile, experience, qualification };
};

/**
 * Parse a resume buffer → { success, parsedData } | { success:false, error }.
 * parsedData: { fullName, email, mobile, experience, qualification, rawTextLength }
 */
export const parseResumeBuffer = async (buffer, mimetype) => {
    try {
        const text = await extractText(buffer, mimetype);
        if (!text || !text.trim()) return { success: false, error: 'Could not read any text from the resume.' };
        const parsedData = extractFields(text);
        parsedData.rawTextLength = text.length;
        return { success: true, parsedData };
    } catch (error) {
        return { success: false, error: error.message || 'Failed to parse resume' };
    }
};
