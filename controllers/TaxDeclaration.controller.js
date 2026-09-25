import { TaxDeclaration } from "../models/TaxDeclaration.model.js";
import { Employee } from "../models/Employee.model.js";
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { Salary } from "../models/Salary.model.js";
import { StatutoryConfig } from "../models/StatutoryConfig.model.js";
import { resolveScopedOrgIds, guardOrgScope, resolveListOrgIds } from "../utils/orgScopeGuard.js";
import { reconcileTDS } from "../utils/tdsReconciliation.js";
import { computeTDSBreakdown } from "../utils/taxSlabs.js";
import { getTaxConfig } from "../utils/taxConfigCache.js";
import { isValidPAN } from "../utils/pan.js";
import { saveFile } from "../utils/fileStore.js";
import { fillDeputedHostFields } from "../utils/deputationVisibility.js";
import NotificationService from "../utils/NotificationService.js";

// Section-wise caps (annual limits in INR); null = no statutory cap (HR approves what's valid)
const SECTION_CAPS = {
    '80C':     150000,
    '80D':     100000,
    '80CCD1B':  50000,
    '24b':     200000,
    'HRA':       null, // exemption is the min of 3 values — no flat cap
    '80G':       null, // varies by type of donation (100%/50% with/without limit)
    '80E':       null, // actual education loan interest paid — no cap
    '80TTA':    10000, // savings interest
    '80EEA':    150000,
};

// Sections NOT allowed under New tax regime
// HRA exemption (§10(13A)) is also unavailable under New regime.
const NEW_REGIME_BLOCKED = ['80C', '80D', '24b', 'HRA', '80G', '80E', '80TTA', '80EEA'];

// ── Window helper ─────────────────────────────────────────────────────────────
// Returns { open: bool, message: string } for declaration or proof window.
// If no window is configured (openDate null) the window is always open.
async function checkDeclarationWindow(orgID, type = 'declaration') {
    const config = await StatutoryConfig.findOne({ organizationID: orgID }).select('taxDeclarationWindow').lean();
    const win = config?.taxDeclarationWindow;
    if (!win?.openDate) return { open: true }; // not configured → always open

    const now = new Date();
    if (type === 'proof') {
        if (!win.proofOpenDate) return { open: true };
        if (now < new Date(win.proofOpenDate)) return { open: false, message: `Proof submission opens on ${new Date(win.proofOpenDate).toLocaleDateString('en-IN')}.` };
        if (win.proofCloseDate && now > new Date(win.proofCloseDate)) return { open: false, message: `Proof submission closed on ${new Date(win.proofCloseDate).toLocaleDateString('en-IN')}.` };
        return { open: true };
    }
    if (now < new Date(win.openDate)) return { open: false, message: `Declaration window opens on ${new Date(win.openDate).toLocaleDateString('en-IN')}.` };
    if (win.closeDate && now > new Date(win.closeDate) && !win.allowLateEdit) return { open: false, message: `Declaration window closed on ${new Date(win.closeDate).toLocaleDateString('en-IN')}. Contact HR for a revision.` };
    return { open: true };
}

// ── Shared: validate + upsert a declaration for a given employee ────────────
// Used by HandleCreateOrUpdateDeclaration for both the self-service and the
// on-behalf-of-employee modes — the caps/regime validation is real business
// logic that must not drift between the two.
// Returns { ok:true, declaration } or { ok:false, status, message, windowClosed? }.
async function buildAndSaveDeclaration({ employeeID, financialYear, taxRegime, declarations, editableStatuses = ['Draft', 'Rejected'], checkWindow = true }) {
    if (!financialYear || !taxRegime || !Array.isArray(declarations)) {
        return { ok: false, status: 400, message: "financialYear, taxRegime, and declarations[] are required" };
    }
    if (declarations.length === 0) {
        return { ok: false, status: 400, message: "Add at least one investment item before saving." };
    }

    // Fetch employee to get organizationID
    const employee = await Employee.findById(employeeID).select('organizationID').lean();
    if (!employee) return { ok: false, status: 404, message: "Employee not found" };

    if (checkWindow) {
        const win = await checkDeclarationWindow(employee.organizationID, 'declaration');
        if (!win.open) return { ok: false, status: 400, message: win.message, windowClosed: true };
    }

    // Check if existing declaration allows editing
    const existing = await TaxDeclaration.findOne({ employee: employeeID, financialYear });
    if (existing && !editableStatuses.includes(existing.status)) {
        return { ok: false, status: 400, message: `Cannot edit declaration in '${existing.status}' status` };
    }

    // Validate regime restrictions & apply caps
    const processedItems = [];

    // Group by section to enforce per-section cap
    const sectionTotals = {};

    for (const item of declarations) {
        if (!item.section || !item.subCategory || item.declaredAmount == null) {
            return { ok: false, status: 400, message: "Each declaration item requires section, subCategory, and declaredAmount" };
        }

        // New regime blocks certain sections
        if (taxRegime === 'New' && NEW_REGIME_BLOCKED.includes(item.section)) {
            return { ok: false, status: 400, message: `Section ${item.section} is not allowed under New tax regime` };
        }

        const amount = Math.max(0, Number(item.declaredAmount) || 0);
        sectionTotals[item.section] = (sectionTotals[item.section] || 0) + amount;

        const processedItem = {
            section: item.section,
            subCategory: item.subCategory,
            declaredAmount: amount,
            approvedAmount: 0,
            proofSubmitted: false,
            proofUrls: [],
            proofStatus: 'Not Submitted',
            proofRejectionReason: ''
        };

        // HRA: preserve rent details so HR can verify the 3-way exemption formula
        if (item.section === 'HRA') {
            processedItem.hraMonthlyRent    = Math.max(0, Number(item.hraMonthlyRent) || 0);
            processedItem.hraIsMetroCity    = Boolean(item.hraIsMetroCity);
            // Annual rent declared; HR uses this + salary data to compute actual exemption
            processedItem.hraComputedExemption = processedItem.hraMonthlyRent * 12;
        }

        processedItems.push(processedItem);
    }

    // Enforce section caps — proportionally scale down if total exceeds cap
    for (const section of Object.keys(sectionTotals)) {
        const cap = SECTION_CAPS[section];
        if (cap && sectionTotals[section] > cap) {
            const scale = cap / sectionTotals[section];
            for (const item of processedItems) {
                if (item.section === section) {
                    item.declaredAmount = Math.round(item.declaredAmount * scale);
                }
            }
            sectionTotals[section] = cap;
        }
    }

    const totalDeclared = processedItems.reduce((sum, item) => sum + item.declaredAmount, 0);

    const upsertData = {
        employee: employeeID,
        organizationID: employee.organizationID,
        financialYear,
        taxRegime,
        declarations: processedItems,
        totalDeclared,
        totalApproved: 0,
        status: 'Draft',
        submittedAt: null,
        reviewedBy: null,
        reviewedByName: '',
        reviewedAt: null,
        reviewRemarks: '',
        caps: Object.fromEntries(Object.entries(SECTION_CAPS).filter(([, v]) => v !== null)),
    };

    const declaration = await TaxDeclaration.findOneAndUpdate(
        { employee: employeeID, financialYear },
        { $set: upsertData },
        { upsert: true, new: true, runValidators: true }
    );

    return { ok: true, declaration };
}

// Resolves a human-readable name for whoever is acting as HR/Admin — shared by
// HandleReviewDeclaration's reviewedByName and this file's on-behalf-of save's
// enteredByName, so the two identity lookups can't drift apart.
async function resolveActorName(req) {
    if (req.HRid) {
        const { HumanResources } = await import("../models/HR.model.js");
        const hr = await HumanResources.findById(req.HRid).select('firstname lastname').lean();
        return hr ? `${hr.firstname || ''} ${hr.lastname || ''}`.trim() : '';
    }
    if (req.AdminId) {
        const { Admin } = await import("../models/Admin.model.js");
        const admin = await Admin.findById(req.AdminId).select('name').lean();
        return admin?.name || '';
    }
    return '';
}

// ── Save / Update Draft ──────────────────────────────────────────────────────
// One function for both the employee's own declaration AND an HR/Owner/Admin
// entering one on the employee's behalf — only which route reaches it decides
// which mode runs (`options.allowOnBehalf`), never client-supplied data alone,
// since the self-service route (`/save`) carries no permission gate. On the
// on-behalf-of path only, `employeeId` in the body picks the target (guarded by
// guardOrgScope) and the resulting record's `enteredBy`/`enteredByName` records
// who actually filled it in — same attribution shape as HandleReviewDeclaration's
// reviewedBy/reviewedByName below.
export const HandleCreateOrUpdateDeclaration = async (req, res, options = {}) => {
    const { allowOnBehalf = false } = options;
    try {
        const selfID = req.EMid || req.userId;
        if (!selfID) return res.status(401).json({ success: false, message: "Unauthorized" });

        const { financialYear, taxRegime, declarations, employeeId, submit } = req.body;

        let employeeID = selfID;
        let onBehalf = false;
        if (allowOnBehalf && employeeId && String(employeeId) !== String(selfID)) {
            const employee = await Employee.findById(employeeId).select('organizationID').lean();
            if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });
            if (!(await guardOrgScope(req, res, employee.organizationID))) return;
            employeeID = employeeId;
            onBehalf = true;
        }

        const result = await buildAndSaveDeclaration({
            employeeID, financialYear, taxRegime, declarations,
            // On-behalf-of entry stays editable up to (and including) HR's own
            // not-yet-reviewed Submitted state, and bypasses the employee-facing
            // declaration window — that window gates self-service, not HR's
            // administrative entry.
            editableStatuses: onBehalf ? ['Draft', 'Rejected', 'Submitted'] : ['Draft', 'Rejected'],
            checkWindow: !onBehalf,
        });
        if (!result.ok) {
            return res.status(result.status).json({ success: false, message: result.message, ...(result.windowClosed ? { windowClosed: true } : {}) });
        }

        let declaration = result.declaration;

        if (onBehalf) {
            declaration.enteredBy = selfID;
            declaration.enteredByName = await resolveActorName(req);
            // `submit:true` flips a fresh Draft straight to Submitted so it's
            // immediately actionable via the existing Review flow — one request
            // instead of a save-then-submit round trip.
            if (submit && declaration.status === 'Draft') {
                declaration.status = 'Submitted';
                declaration.submittedAt = new Date();
            }
            await declaration.save();
        }

        return res.status(200).json({ success: true, message: onBehalf && submit ? "Declaration entered and submitted for review" : "Declaration saved", data: declaration });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── Employee: Submit for Review ──────────────────────────────────────────────
export const HandleSubmitDeclaration = async (req, res) => {
    try {
        const employeeID = req.EMid || req.userId;
        const { declarationId } = req.body;

        if (!declarationId) return res.status(400).json({ success: false, message: "declarationId is required" });

        const declaration = await TaxDeclaration.findOne({ _id: declarationId, employee: employeeID });
        if (!declaration) return res.status(404).json({ success: false, message: "Declaration not found" });

        if (declaration.status !== 'Draft') {
            return res.status(400).json({ success: false, message: `Cannot submit declaration in '${declaration.status}' status. Only Draft declarations can be submitted.` });
        }

        declaration.status = 'Submitted';
        declaration.submittedAt = new Date();
        await declaration.save();

        return res.status(200).json({ success: true, message: "Declaration submitted for review", data: declaration });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── Get a declaration by FY — own, or (on-behalf-of route only) an employee's ──
export const HandleGetMyDeclaration = async (req, res, options = {}) => {
    const { allowOnBehalf = false } = options;
    try {
        const selfID = req.EMid || req.userId;
        const { financialYear, employeeId } = req.params;
        if (!financialYear) return res.status(400).json({ success: false, message: "financialYear is required" });

        let employeeID = selfID;
        if (allowOnBehalf && employeeId) {
            const employee = await Employee.findById(employeeId).select('organizationID').lean();
            if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });
            if (!(await guardOrgScope(req, res, employee.organizationID))) return;
            employeeID = employeeId;
        }

        const declaration = await TaxDeclaration.findOne({ employee: employeeID, financialYear }).lean();

        return res.status(200).json({ success: true, data: declaration || null });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── Employee: Submit Proofs ──────────────────────────────────────────────────
export const HandleSubmitProofs = async (req, res) => {
    try {
        const employeeID = req.EMid || req.userId;
        const { declarationId, itemId, proofUrls } = req.body;

        if (!declarationId || !itemId || !Array.isArray(proofUrls) || proofUrls.length === 0) {
            return res.status(400).json({ success: false, message: "declarationId, itemId, and proofUrls[] are required" });
        }

        const declaration = await TaxDeclaration.findOne({ _id: declarationId, employee: employeeID });
        if (!declaration) return res.status(404).json({ success: false, message: "Declaration not found" });

        const item = declaration.declarations.id(itemId);
        if (!item) return res.status(404).json({ success: false, message: "Declaration item not found" });

        item.proofUrls = proofUrls;
        item.proofSubmitted = true;
        item.proofStatus = 'Submitted';
        item.proofRejectionReason = '';
        await declaration.save();

        return res.status(200).json({ success: true, message: "Proofs submitted", data: declaration });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── Upload a single proof document — own, or (on-behalf-of route only) an employee's ──
// Accepts multipart/form-data with fields: declarationId, itemId, file (single).
// Appends the served URL to the item's proofUrls and marks proofStatus = 'Submitted'.
export const HandleUploadProofDoc = async (req, res, options = {}) => {
    const { allowOnBehalf = false } = options;
    try {
        const selfID = req.EMid || req.userId;
        if (!selfID) return res.status(401).json({ success: false, message: "Unauthorized" });

        if (!req.file) return res.status(400).json({ success: false, message: "No file uploaded" });

        const { declarationId, itemId } = req.body;
        if (!declarationId || !itemId) {
            return res.status(400).json({ success: false, message: "declarationId and itemId are required" });
        }

        const declaration = allowOnBehalf
            ? await TaxDeclaration.findById(declarationId)
            : await TaxDeclaration.findOne({ _id: declarationId, employee: selfID });
        if (!declaration) return res.status(404).json({ success: false, message: "Declaration not found" });
        if (allowOnBehalf && !(await guardOrgScope(req, res, declaration.organizationID))) return;

        const item = declaration.declarations.id(itemId);
        if (!item) return res.status(404).json({ success: false, message: "Declaration item not found" });

        // Persist the proof (Azure Blob in prod, disk fallback), namespaced per declaration.
        const { ref: fileUrl } = await saveFile({
            buffer: req.file.buffer, category: 'tax-proofs', subpath: String(declarationId),
            originalname: req.file.originalname, contentType: req.file.mimetype,
        });

        item.proofUrls.push(fileUrl);
        item.proofSubmitted = true;
        item.proofStatus = 'Submitted';
        item.proofRejectionReason = '';

        await declaration.save();

        return res.status(200).json({ success: true, message: "Proof uploaded", fileUrl, data: declaration });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── HR/Admin: List All Declarations ──────────────────────────────────────────
export const HandleGetAllDeclarations = async (req, res) => {
    try {
        const { financialYear, status, organizationID, page = 1, limit = 50 } = req.query;

        const query = {};

        // Org access check — Admin sees every org unless it narrows via `organizationID`;
        // an HR/scoped caller is always confined to own tree ∪ grant, optionally narrowed
        // further by the same param. See resolveListOrgIds' own doc comment.
        const orgIds = await resolveListOrgIds(req, organizationID);
        if (orgIds) query.organizationID = { $in: orgIds };

        if (financialYear) query.financialYear = financialYear;
        if (status) query.status = status;

        const skip = (Number(page) - 1) * Number(limit);

        const [declarations, total] = await Promise.all([
            TaxDeclaration.find(query)
                .populate({
                    path: 'employee',
                    select: 'firstname lastname empCode email department designation',
                    populate: [
                        { path: 'department', select: 'name' },
                        { path: 'designation', select: 'name' }
                    ]
                })
                .populate({ path: 'organizationID', select: 'name' })
                .sort({ updatedAt: -1 })
                .skip(skip)
                .limit(Number(limit))
                .lean(),
            TaxDeclaration.countDocuments(query)
        ]);
        await fillDeputedHostFields(declarations.map(d => d.employee).filter(Boolean));

        return res.status(200).json({
            success: true,
            data: declarations,
            total,
            page: Number(page),
            totalPages: Math.ceil(total / Number(limit))
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── HR/Admin: Review Declaration ─────────────────────────────────────────────
export const HandleReviewDeclaration = async (req, res) => {
    try {
        const { declarationId, items, status, remarks } = req.body;

        if (!declarationId || !Array.isArray(items) || !status) {
            return res.status(400).json({ success: false, message: "declarationId, items[], and status are required" });
        }

        if (!['Approved', 'Partially Approved', 'Rejected'].includes(status)) {
            return res.status(400).json({ success: false, message: "status must be 'Approved', 'Partially Approved', or 'Rejected'" });
        }

        const declaration = await TaxDeclaration.findById(declarationId);
        if (!declaration) return res.status(404).json({ success: false, message: "Declaration not found" });
        if (!(await guardOrgScope(req, res, declaration.organizationID))) return;

        // Update each item's approvedAmount
        for (const update of items) {
            const item = declaration.declarations.id(update.itemId);
            if (item) {
                item.approvedAmount = Math.max(0, Number(update.approvedAmount) || 0);
            }
        }

        // Calculate totalApproved
        declaration.totalApproved = declaration.declarations.reduce((sum, item) => sum + (item.approvedAmount || 0), 0);

        // Determine reviewer identity
        const reviewerId = req.HRid || req.AdminId || req.EMid || req.userId;
        declaration.reviewedBy = reviewerId;
        declaration.reviewedByName = await resolveActorName(req);
        declaration.reviewedAt = new Date();
        declaration.reviewRemarks = remarks || '';

        // Auto-transition approved declarations to 'Proof Pending' when there are
        // approved items that still need proof documents. HR can override to 'Approved'
        // if they waive proof requirement (e.g., small amounts, trusted employees).
        if (['Approved', 'Partially Approved'].includes(status)) {
            const hasApprovedItemsNeedingProof = declaration.declarations.some(
                item => (item.approvedAmount || 0) > 0 && item.proofStatus === 'Not Submitted'
            );
            declaration.status = hasApprovedItemsNeedingProof ? 'Proof Pending' : status;
        } else {
            declaration.status = status;
        }

        await declaration.save();

        // WS2: approved deductions changed → re-spread this employee's remaining-months TDS
        // so the year-end total stays correct and past over-deduction is recovered forward.
        // Non-fatal: a reconciliation hiccup must never block the review itself.
        let reconciliation = null;
        try {
            reconciliation = await reconcileTDS(declaration.employee, declaration.financialYear, `Declaration ${status.toLowerCase()}`);
            if (reconciliation?.applied) {
                NotificationService.emit({
                    type: "tdsRecalculated",
                    orgID: declaration.organizationID,
                    title: "TDS Updated for FY " + declaration.financialYear,
                    body: reconciliation.message,
                    recipients: [{ user: declaration.employee }],
                    link: "/my-tax-declaration",
                    relatedModel: "TaxDeclaration",
                    relatedId: declaration._id,
                }).catch(() => {});
            }
        } catch (reErr) {
            console.error("[TaxDeclaration/review] TDS reconciliation (non-fatal):", reErr.message);
        }

        return res.status(200).json({ success: true, message: `Declaration ${status.toLowerCase()}`, data: declaration, reconciliation });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── HR/Admin: Manually recompute an employee's mid-year TDS reconciliation ─────
// Reuses the same reconcileTDS used on review — a one-click "Recalculate TDS" for HR.
export const HandleRecalculateTDS = async (req, res) => {
    try {
        const { employeeId, financialYear } = req.body;
        if (!employeeId || !financialYear) {
            return res.status(400).json({ success: false, message: "employeeId and financialYear are required" });
        }

        // Org-scope guard: HR can only touch employees within their org subtree.
        const employee = await Employee.findById(employeeId).select("organizationID").lean();
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });
        if (req.ORGID) {
            const allowed = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md
            if (!allowed.includes(String(employee.organizationID))) {
                return res.status(403).json({ success: false, message: "Not authorized for this employee" });
            }
        }

        const reconciliation = await reconcileTDS(employeeId, financialYear, "Manual recalculation by HR");
        if (reconciliation?.applied) {
            NotificationService.emit({
                type: "tdsRecalculated",
                orgID: employee.organizationID,
                title: "TDS Updated for FY " + financialYear,
                body: reconciliation.message,
                recipients: [{ user: employeeId }],
                link: "/my-tax-declaration",
                relatedModel: "TaxDeclaration",
            }).catch(() => {});
        }
        return res.status(200).json({ success: true, message: "TDS recalculated", reconciliation });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── HR/Admin: Verify Proofs ──────────────────────────────────────────────────
export const HandleVerifyProofs = async (req, res) => {
    try {
        const { declarationId, items } = req.body;

        if (!declarationId || !Array.isArray(items)) {
            return res.status(400).json({ success: false, message: "declarationId and items[] are required" });
        }

        const declaration = await TaxDeclaration.findById(declarationId);
        if (!declaration) return res.status(404).json({ success: false, message: "Declaration not found" });
        if (!(await guardOrgScope(req, res, declaration.organizationID))) return;

        // Update each item's proofStatus
        for (const update of items) {
            const item = declaration.declarations.id(update.itemId);
            if (item) {
                if (!['Verified', 'Rejected'].includes(update.proofStatus)) continue;
                item.proofStatus = update.proofStatus;
                if (update.proofStatus === 'Rejected') {
                    item.proofRejectionReason = update.rejectionReason || '';
                } else {
                    item.proofRejectionReason = '';
                }
            }
        }

        // If all submitted items are verified, set declaration status to 'Proof Verified'
        const submittedItems = declaration.declarations.filter(item => item.proofSubmitted);
        const allVerified = submittedItems.length > 0 && submittedItems.every(item => item.proofStatus === 'Verified');

        if (allVerified) {
            declaration.status = 'Proof Verified';
        }

        await declaration.save();

        return res.status(200).json({ success: true, message: "Proofs updated", data: declaration });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── Employee: Live TDS Preview (Old vs New regime comparison) ─────────────────
// Called by the employee declaration form on every item change.
// Returns both regime breakdowns + recommendation — no DB write, pure computation.
export const HandleTDSPreview = async (req, res) => {
    try {
        const employeeID = req.EMid || req.userId;
        if (!employeeID) return res.status(401).json({ success: false, message: "Unauthorized" });

        const { financialYear, declarations = [] } = req.body;
        if (!financialYear) return res.status(400).json({ success: false, message: "financialYear required" });

        const employee = await Employee.findById(employeeID)
            .select('organizationID panNumber taxRegimePreference')
            .lean();
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });

        // Get monthly gross from most recent salary calculation (most accurate projection)
        const latestCalc = await SalaryCalculation.findOne({ employee: employeeID })
            .sort({ year: -1, month: -1 })
            .select('grossSalary')
            .lean();

        // Fallback to Salary.netpay (total CTC from structure)
        let monthlyGross = latestCalc?.grossSalary;
        if (!monthlyGross) {
            const latestSalary = await Salary.findOne({ employee: employeeID }).select('netpay').lean();
            monthlyGross = latestSalary?.netpay ? latestSalary.netpay / 12 : 0;
        }

        if (!monthlyGross) return res.status(200).json({ success: true, data: null, message: "No salary data found — run a salary calculation first" });

        const panValid = isValidPAN(employee.panNumber);
        const taxCfg   = await getTaxConfig(financialYear);

        // Old regime: all sections count
        const oldApproved = declarations.reduce((s, d) => s + (Number(d.declaredAmount) || 0), 0);
        // New regime: only non-blocked sections count
        const newApproved = declarations
            .filter(d => !NEW_REGIME_BLOCKED.includes(d.section))
            .reduce((s, d) => s + (Number(d.declaredAmount) || 0), 0);

        const oldBreakdown = computeTDSBreakdown({
            monthlyGross, regime: 'Old', approvedDeductions: oldApproved,
            panValid, taxCfg, declarationItems: declarations,
        });
        const newBreakdown = computeTDSBreakdown({
            monthlyGross, regime: 'New', approvedDeductions: newApproved,
            panValid, taxCfg,
            declarationItems: declarations.filter(d => !NEW_REGIME_BLOCKED.includes(d.section)),
        });

        const recommended      = (oldBreakdown.monthlyTDS <= newBreakdown.monthlyTDS) ? 'Old' : 'New';
        const monthlySavings   = Math.abs(oldBreakdown.monthlyTDS - newBreakdown.monthlyTDS);
        const annualSavings    = monthlySavings * 12;

        return res.status(200).json({
            success: true,
            data: {
                monthlyGross: Math.round(monthlyGross),
                Old: oldBreakdown,
                New: newBreakdown,
                recommended,
                monthlySavings,
                annualSavings,
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── Employee: Get declaration window status ────────────────────────────────────
export const HandleGetDeclarationWindow = async (req, res) => {
    try {
        const employeeID = req.EMid || req.userId;
        const employee = await Employee.findById(employeeID).select('organizationID').lean();
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });

        const config = await StatutoryConfig.findOne({ organizationID: employee.organizationID })
            .select('taxDeclarationWindow').lean();
        const win = config?.taxDeclarationWindow || {};

        const now = new Date();
        const declarationOpen =
            !win.openDate ||
            (now >= new Date(win.openDate) && (!win.closeDate || now <= new Date(win.closeDate) || win.allowLateEdit));
        const proofOpen =
            !win.proofOpenDate ||
            (now >= new Date(win.proofOpenDate) && (!win.proofCloseDate || now <= new Date(win.proofCloseDate)));

        return res.status(200).json({
            success: true,
            data: {
                declarationOpen,
                proofOpen,
                openDate:       win.openDate       || null,
                closeDate:      win.closeDate       || null,
                proofOpenDate:  win.proofOpenDate   || null,
                proofCloseDate: win.proofCloseDate  || null,
                allowLateEdit:  win.allowLateEdit   || false,
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── Employee: Save / Update Previous Employer Income (Form 12B) ───────────────
export const HandleUpsertPreviousEmployer = async (req, res) => {
    try {
        const employeeID = req.EMid || req.userId;
        if (!employeeID) return res.status(401).json({ success: false, message: "Unauthorized" });

        const { financialYear, employerName, grossSalary, tdsDeducted, monthsWorked, form16Url } = req.body;
        if (!financialYear) return res.status(400).json({ success: false, message: "financialYear required" });

        // Must have an existing declaration to attach prev employer income
        const declaration = await TaxDeclaration.findOne({ employee: employeeID, financialYear });
        if (!declaration) return res.status(404).json({ success: false, message: "No declaration found for this FY. Save a declaration first." });

        declaration.previousEmployer = {
            enabled:      true,
            employerName: employerName || '',
            grossSalary:  Math.max(0, Number(grossSalary) || 0),
            tdsDeducted:  Math.max(0, Number(tdsDeducted) || 0),
            monthsWorked: Math.min(12, Math.max(0, Number(monthsWorked) || 0)),
            form16Url:    form16Url || '',
            verifiedByHR: false, // resets verification on any edit
        };

        await declaration.save();

        // Trigger TDS reconciliation so the new income is factored in
        try {
            await reconcileTDS(employeeID, financialYear, "Previous employer income updated");
        } catch (_) { /* non-fatal */ }

        return res.status(200).json({ success: true, message: "Previous employer income saved", data: declaration });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── Employee: Remove Previous Employer Income ──────────────────────────────────
export const HandleRemovePreviousEmployer = async (req, res) => {
    try {
        const employeeID = req.EMid || req.userId;
        const { financialYear } = req.body;
        if (!financialYear) return res.status(400).json({ success: false, message: "financialYear required" });

        const declaration = await TaxDeclaration.findOne({ employee: employeeID, financialYear });
        if (!declaration) return res.status(404).json({ success: false, message: "Declaration not found" });

        declaration.previousEmployer = { enabled: false, employerName: '', grossSalary: 0, tdsDeducted: 0, monthsWorked: 0, form16Url: '', verifiedByHR: false };
        await declaration.save();

        return res.status(200).json({ success: true, message: "Previous employer income removed", data: declaration });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── HR/Admin: Verify Previous Employer Form 16 ────────────────────────────────
export const HandleVerifyPreviousEmployer = async (req, res) => {
    try {
        const { declarationId, verified } = req.body;
        if (!declarationId) return res.status(400).json({ success: false, message: "declarationId required" });

        const declaration = await TaxDeclaration.findById(declarationId);
        if (!declaration) return res.status(404).json({ success: false, message: "Declaration not found" });
        if (!(await guardOrgScope(req, res, declaration.organizationID))) return;

        declaration.previousEmployer.verifiedByHR = Boolean(verified);
        await declaration.save();

        // Re-run reconciliation with updated verified status
        try {
            await reconcileTDS(declaration.employee, declaration.financialYear, `Previous employer Form 16 ${verified ? 'verified' : 'unverified'} by HR`);
        } catch (_) { /* non-fatal */ }

        return res.status(200).json({ success: true, message: `Previous employer income ${verified ? 'verified' : 'unverified'}`, data: declaration });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

