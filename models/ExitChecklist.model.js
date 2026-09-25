import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

// Default checklist template — HR can customise per resignation
//
// `letterTypeKey` binds a checklist item to a real LetterType. Marking such an item
// Completed ISSUES that letter (ExitChecklist.controller.js), instead of the tick being
// an unverified claim that someone did it by hand somewhere else. It is a KEY, not an
// _id, for the same reason everything else in this engine resolves by key: cloning a
// letter type to customise it mints a new _id and would detach the binding.
//
// Matching on the key rather than on `itemName` matters because HR can rename items and
// add their own — a company that renames this to "Service Letter Issued" keeps the
// binding, and a company that adds an unrelated item never accidentally issues anything.
export const DEFAULT_CHECKLIST_ITEMS = [
    { department: 'IT',      itemName: 'Laptop / Desktop Returned', assetCategoryCode: 'it_equipment' },
    { department: 'IT',      itemName: 'System Access Revoked' },
    { department: 'IT',      itemName: 'Email Account Deactivated' },
    { department: 'Admin',   itemName: 'ID Card Returned', assetCategoryCode: 'access_card' },
    { department: 'Admin',   itemName: 'Access Card / Keys Returned', assetCategoryCode: 'access_card' },
    { department: 'Finance', itemName: 'Salary Advance / Loan Cleared' },
    { department: 'Finance', itemName: 'Pending Expense Claims Settled' },
    { department: 'HR',      itemName: 'PF / ESI Paperwork Completed' },
    { department: 'HR',      itemName: 'Relieving Letter Issued',  letterTypeKey: 'relieving' },
    { department: 'HR',      itemName: 'Experience Letter Issued', letterTypeKey: 'experience' },
    { department: 'Manager', itemName: 'Knowledge Transfer Completed' },
    { department: 'Manager', itemName: 'Project / Task Handover Done' },
];

/**
 * Checklists CREATED BEFORE `letterTypeKey` existed have no binding on their items, and
 * they are the majority of live data. This maps the two shipped item names so those
 * checklists issue letters too.
 *
 * Deliberately a FALLBACK, consulted only when the item carries no key of its own: an item
 * that has been explicitly bound (or explicitly unbound, by an HR who edited it) must win
 * over a name match.
 */
export const LEGACY_LETTER_ITEM_NAMES = {
    'Relieving Letter Issued': 'relieving',
    'Experience Letter Issued': 'experience',
};

/** The letter type a checklist item should issue, or '' if it issues nothing. */
export const letterKeyForItem = (item) =>
    item?.letterTypeKey || LEGACY_LETTER_ITEM_NAMES[item?.itemName] || '';

/**
 * `assetCategoryCode` binds a checklist item to an `asset.category` Lookup code (see
 * DEFAULT_CHECKLIST_ITEMS above), mirroring `letterTypeKey` exactly (module plan §A4.1).
 * '' = a plain item that verifies nothing. Same legacy-name fallback shape as
 * LEGACY_LETTER_ITEM_NAMES, for checklists created before this binding existed.
 *
 * Known limitation: "ID Card Returned" and "Access Card / Keys Returned" both resolve to
 * the single seeded 'access_card' category (there is no separate ID-card category) — an
 * employee with open assignments in that category will see the SAME pending assets listed
 * on both items. Ticking either one performs the actual return (see
 * ExitChecklist.controller.js), so ticking the other afterward finds nothing left open and
 * is a safe no-op rather than a double-return.
 */
export const LEGACY_ASSET_ITEM_NAMES = {
    'Laptop / Desktop Returned': 'it_equipment',
    'ID Card Returned': 'access_card',
    'Access Card / Keys Returned': 'access_card',
};

export const assetCategoryForItem = (item) =>
    item?.assetCategoryCode || LEGACY_ASSET_ITEM_NAMES[item?.itemName] || '';

const ChecklistItemSchema = new mongoose.Schema({
    department: {
        type: String,
        required: true
    },
    itemName: {
        type: String,
        required: true
    },
    // Binds this item to a LetterType by key (see DEFAULT_CHECKLIST_ITEMS above).
    // '' = a plain checklist item that issues nothing.
    letterTypeKey: {
        type: String,
        default: ''
    },
    // The letter that was issued when this item was completed, so the tick links to the
    // actual document rather than only asserting one exists.
    issuedLetterID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'IssuedLetter',
        default: null
    },
    // Binds this item to an `asset.category` Lookup code (see assetCategoryForItem above).
    // '' = a plain item that verifies nothing.
    assetCategoryCode: {
        type: String,
        default: ''
    },
    // The leaver's OPEN AssetAssignment row(s) in that category, stamped at checklist
    // generation time. Ticking this item Completed performs the actual return against each
    // of these (ExitChecklist.controller.js) rather than only asserting one happened.
    assetAssignmentIDs: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AssetAssignment'
    }],
    status: {
        type: String,
        enum: ['Pending', 'Completed', 'NA'],
        default: 'Pending'
    },
    completedBy: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'completedByType',
        default: null
    },
    completedByType: {
        type: String,
        enum: ['HumanResources', 'Admin', 'Employee', 'Manager'],
        default: null
    },
    completedByName: {
        type: String,
        default: ''
    },
    completedAt: {
        type: Date,
        default: null
    },
    remarks: {
        type: String,
        default: ''
    }
}, { _id: true });

const ExitChecklistSchema = new mongoose.Schema({
    employee: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee',
        required: true
    },
    resignation: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Resignation',
        required: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    },
    items: [ChecklistItemSchema],
    overallStatus: {
        type: String,
        enum: ['Pending', 'In-Progress', 'Completed'],
        default: 'Pending'
    }
}, { timestamps: true });

// Recompute overallStatus before every save
ExitChecklistSchema.pre('save', function (next) {
    if (!this.items || this.items.length === 0) {
        this.overallStatus = 'Pending';
        return next();
    }
    const active = this.items.filter(i => i.status !== 'NA');
    const done   = active.filter(i => i.status === 'Completed').length;
    if (done === 0) this.overallStatus = 'Pending';
    else if (done === active.length) this.overallStatus = 'Completed';
    else this.overallStatus = 'In-Progress';
    next();
});

ExitChecklistSchema.index({ employee: 1 });
ExitChecklistSchema.index({ resignation: 1 }, { unique: true });

export const ExitChecklist = tenantModel('ExitChecklist', ExitChecklistSchema);
