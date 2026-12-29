import express from 'express';
import {
    HandleIssueLetter,
    HandleBulkIssueLetters,
    HandleCtcPreview,
    HandleApplyHike,
    HandleResolveDesign,
    HandleEmployeeSalaryStructure,
    HandleBatchEmployeeSalaryStructure,
    HandleReleaseLetters,
    HandleApproveLetter,
    HandleRejectLetter,
    HandleDeleteIssuedLetter,
    HandleAllIssuedLetters,
    HandleGetIssuedLetter,
    HandleAttachLetterPdf,
    HandleMaterializeLetter,
    HandleMaterializePending,
    HandleGetMyLetters,
    HandleGetMyLetter,
    HandleAcknowledgeMyLetter,
    HandleAttachMyLetterPdf,
    HandleMaterializeMyLetter,
} from '../controllers/IssuedLetter.controller.js';
import { VerifyHRorAdminToken, VerifyAnyAuthenticatedUser, VerifyEmployeeOrHRSelfToken } from '../middlewares/Auth.middleware.js';
import { authorizeOrRole } from '../middlewares/authorizePermission.js';
import { letterPdfUpload } from '../middlewares/upload.middleware.js';
import { requireOrgFeature } from '../middlewares/requireOrgFeature.js';

const router = express.Router();

// Same guard style as routes/LetterType.route.js: authorizeOrRole keeps the legacy
// HR/Admin roles working while also admitting a permitted employee who holds the RBAC key.
const readAuth   = [VerifyAnyAuthenticatedUser, authorizeOrRole('LETTER_VIEW', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')];
const issueAuth  = [VerifyHRorAdminToken, authorizeOrRole('LETTER_ISSUE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')];
// Approving is a SEPARATE authority from issuing — the whole point of an approval step is
// that the person who raised the letter is not the person who releases it.
const approveAuth = [VerifyHRorAdminToken, authorizeOrRole('LETTER_APPROVE', 'HR-Admin', 'Admin')];

// ─── Employee self-service ("My Letters") ─────────────────────────────────────
// NO permission key, by design: reading a letter that was issued TO YOU is not an
// entitlement an administrator grants, it is the point of issuing it. Every one of these
// handlers is scoped to `subject.employeeID === req.EMid` in the QUERY, so the token is
// the whole authorization — there is no id a caller can pass to reach someone else's
// letter. Registered BEFORE '/:letterID' so "my" is never read as a letter id.
router.get('/my', VerifyEmployeeOrHRSelfToken, HandleGetMyLetters);
router.get('/my/:letterID', VerifyEmployeeOrHRSelfToken, HandleGetMyLetter);
// The employee e-signature. The candidate equivalent lives on the OTP-gated careers
// route (Careers.controller.js HandleRespondOffer) — same acknowledgement record, a
// different proof of identity.
router.post('/my/:letterID/acknowledge', VerifyEmployeeOrHRSelfToken, HandleAcknowledgeMyLetter);
// Materialize-on-first-open has to work for the subject too, or an employee's own letter
// would sit unrasterized until an HR happened to open it.
router.post('/my/:letterID/attach', VerifyEmployeeOrHRSelfToken, letterPdfUpload.single('file'), HandleAttachMyLetterPdf);
// PREFERRED over /attach: the server renders it, so an employee opening an older letter is
// never the one whose browser has to rasterize a multi-page legal document.
router.post('/my/:letterID/materialize', VerifyEmployeeOrHRSelfToken, HandleMaterializeMyLetter);

// ─── Read ─────────────────────────────────────────────────────────────────────
router.get('/all', ...readAuth, HandleAllIssuedLetters);

// ─── Issue ────────────────────────────────────────────────────────────────────
// Gated: these are the only two "create a new IssuedLetter" entry points — same rule
// as Shifts/Visit Tracking (gate CREATE, never read/act-on-existing). The real,
// automation-covering gate is inside issueOneLetter() itself (IssuedLetter.controller.js) —
// this route-level check is defense-in-depth / a faster 403 for the human-driven path.
router.post('/issue', ...issueAuth, requireOrgFeature('lettersModuleEnabled'), HandleIssueLetter);
// Bulk sits on the SAME authority as single issue, not a stronger one: it is the same
// decision taken once for many people, and the letter type's own `policy.allowBulk` is
// what decides whether a given letter may be mass-issued at all. Registered before the
// /:letterID param route for the same reason as everything else here.
router.post('/issue-bulk', ...issueAuth, requireOrgFeature('lettersModuleEnabled'), HandleBulkIssueLetters);
// Prices typed component amounts for the annexure form. Read-only — nothing is issued.
router.post('/ctc-preview', ...issueAuth, HandleCtcPreview);
router.post('/apply-hike', ...issueAuth, HandleApplyHike);
// The design issuance will actually pick for this employee/org — read-only. Prevents
// Preview (which used to list-and-take-first) from showing a different letter than Issue.
router.get('/resolve-design', ...issueAuth, HandleResolveDesign);
// What the employee is paid today, so an increment letter's "previous structure" is read
// rather than retyped. Read-only.
router.get('/employee-salary-structure', ...issueAuth, HandleEmployeeSalaryStructure);
// Same lookup for many employees at once — feeds the Bulk Issue hike grid so it doesn't
// fire one request per selected employee. Read-only.
router.get('/employee-salary-structure/batch', ...issueAuth, HandleBatchEmployeeSalaryStructure);
// Hand held letters to their subjects — the last step of issue → print → sign → scan →
// release. Same authority as issuing: it is the same decision, taken later.
// Registered before the /:letterID param route so it is not swallowed by it.
router.post('/release', ...issueAuth, HandleReleaseLetters);

// ─── Materialization ──────────────────────────────────────────────────────────
// Storing the PDF of an ALREADY-issued letter is not itself an issuing decision — the
// letter exists either way — so it sits on LETTER_VIEW rather than LETTER_ISSUE. Anyone
// who may open a letter may cause its PDF to be stored, which is exactly how the
// materialize-on-first-open model is meant to work.
router.post('/:letterID/attach', ...readAuth, letterPdfUpload.single('file'), HandleAttachLetterPdf);
// Server-side rendering — same authority, no upload. The server renders the letter's own
// stored HTML, so nothing about the document can change; it is the browser-free equivalent
// of /attach and the reason a letter no longer needs anyone to open it to get a PDF.
// Registered BEFORE the ':letterID' GET for the same reason as everything else here.
router.post('/materialize-pending', ...readAuth, HandleMaterializePending);
router.post('/:letterID/materialize', ...readAuth, HandleMaterializeLetter);

// ─── Approval ─────────────────────────────────────────────────────────────────
router.patch('/:letterID/approve', ...approveAuth, HandleApproveLetter);
router.patch('/:letterID/reject', ...approveAuth, HandleRejectLetter);

// ─── Delete / Revoke ────────────────────────────────────────────────────────────
// Same authority as issuing: it is the same decision (whether this letter should exist),
// taken later. An unnumbered letter is hard-deleted; a numbered one is revoked instead —
// see the handler for why.
router.delete('/:letterID', ...issueAuth, HandleDeleteIssuedLetter);

// Param route LAST so it cannot swallow /all or /issue.
router.get('/:letterID', ...readAuth, HandleGetIssuedLetter);

export default router;
