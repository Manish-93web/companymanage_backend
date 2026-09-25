// Seeds realistic Asset-module demo data into the "Test Organization" (LOCAL dev DB copy
// only — verified by scripts/checkTestOrgForAssetSeed.js before writing anything) so the W1+W2
// Asset/ExitChecklist/F&F work can be browser-verified against real-looking records instead of
// an empty register. Reuses the ACTUAL engine code wherever it exists (allocateAssetCode,
// bindOpenAssetAssignmentsToChecklistItems, calculateAndSaveFFS) rather than hand-rolling
// parallel logic, so this run also doubles as a smoke test of that code.
//
// Run: node scripts/seedAssetModuleTestData.js
import dotenv from 'dotenv'
dotenv.config()
import { ConnectDB } from '../config/connectDB.js'
import { Organization } from '../models/Organization.model.js'
import { Employee } from '../models/Employee.model.js'
import { Asset } from '../models/Asset.model.js'
import { AssetAssignment } from '../models/AssetAssignment.model.js'
import { Resignation } from '../models/Resignation.model.js'
import { ExitChecklist, DEFAULT_CHECKLIST_ITEMS } from '../models/ExitChecklist.model.js'
import { FullFinalSettlement } from '../models/FullFinalSettlement.model.js'
import { allocateAssetCode } from '../utils/assetNumbering.js'
import { bindOpenAssetAssignmentsToChecklistItems } from '../utils/exitAssetBinding.js'
import { calculateAndSaveFFS } from '../utils/ffsEngine.js'

await ConnectDB()

const org = await Organization.findOne({ name: 'Test Organization' })
if (!org) throw new Error('Test Organization not found — aborting, refusing to guess an org')
const orgId = org._id

const daysAgo = (n) => new Date(Date.now() - n * 86400000)
const daysFromNow = (n) => new Date(Date.now() + n * 86400000)

async function createAsset({ categoryCode, name, make, model, serialNumber, purchaseCost, purchaseDaysAgo, warrantyDays, depreciationYears, condition, vendorName, status = 'in_stock' }) {
    const assetCode = await allocateAssetCode(orgId, categoryCode)
    return Asset.create({
        assetCode, organizationID: orgId, categoryCode, name, make, model, serialNumber,
        purchaseDate: daysAgo(purchaseDaysAgo), purchaseCost, vendorName,
        warrantyExpiryDate: warrantyDays != null ? daysFromNow(warrantyDays) : null,
        depreciationYears, condition, status, isRecoverableAtExit: true,
    })
}

async function assignAsset(asset, employeeID, { issuedDaysAgo = 30, acknowledge = true, condition } = {}) {
    const assignment = await AssetAssignment.create({
        assetID: asset._id, employeeID, organizationID: orgId,
        issuedAt: daysAgo(issuedDaysAgo), issuedByModel: 'System',
        issueCondition: condition || asset.condition, status: acknowledge ? 'acknowledged' : 'issued',
        acknowledgedAt: acknowledge ? daysAgo(issuedDaysAgo - 1) : null,
        acknowledgementMethod: acknowledge ? 'portal' : null,
    })
    asset.status = 'assigned'
    asset.assignedTo = employeeID
    asset.currentAssignmentID = assignment._id
    await asset.save()
    return assignment
}

const emp = {}
for (const code of ['EMP0002', 'EMP0003', 'EMP0004', 'EMP0007', 'EMP0008', 'EMP0009']) {
    emp[code] = await Employee.findOne({ organizationID: orgId, empCode: code })
}

console.log('── Enabling assetModuleEnabled for Test Organization ──')
await Organization.updateOne({ _id: orgId }, { $set: { 'featuresConfig.moduleToggles.assetModuleEnabled': true } })

console.log('── Clearing any prior run of this seed script (idempotent re-run) ──')
// Only Asset/AssetAssignment are wholly owned by this script — safe to wipe and re-seed.
// Resignation/ExitChecklist/FullFinalSettlement are NOT touched here except for the two
// specific employees this script explicitly manages below (Anjali Mehta / Ashu Singh),
// so pre-existing unrelated test records for other employees are left alone.
await AssetAssignment.deleteMany({ organizationID: orgId })
await Asset.deleteMany({ organizationID: orgId })

console.log('── Seeding asset register ──')

// 1) Anjali Mehta (EMP0004) — the LIVE demo: an employee mid-exit with open custody, so
// opening ProcessExitWizard for her shows the new "pending asset" badge + inline return panel.
const laptop1 = await createAsset({
    categoryCode: 'it_equipment', name: 'Dell Latitude 5440', make: 'Dell', model: 'Latitude 5440',
    serialNumber: 'DL5440-88213', purchaseCost: 62000, purchaseDaysAgo: 420, warrantyDays: 300,
    depreciationYears: 3, condition: 'good', vendorName: 'Dell India Pvt Ltd',
})
await assignAsset(laptop1, emp.EMP0004._id, { issuedDaysAgo: 400 })

const accessCard1 = await createAsset({
    categoryCode: 'access_card', name: 'Employee Access Card', make: '', model: '',
    serialNumber: 'AC-2201', purchaseCost: 500, purchaseDaysAgo: 400, warrantyDays: null,
    depreciationYears: 1, condition: 'good', vendorName: 'SecureID Systems',
})
await assignAsset(accessCard1, emp.EMP0004._id, { issuedDaysAgo: 400 })

// 2) Ashu Singh (EMP0003) — HISTORICAL demo: already relieved, laptop came back damaged with a
// pending recovery — his EXISTING Draft F&F gets recalculated for real below so its deductions
// pick up the new "Asset Recovery" line alongside the Loan Recovery line already on it.
const laptop2 = await createAsset({
    categoryCode: 'it_equipment', name: 'HP ProBook 440 G9', make: 'HP', model: 'ProBook 440 G9',
    serialNumber: 'HP440G9-55291', purchaseCost: 58000, purchaseDaysAgo: 700, warrantyDays: -30,
    depreciationYears: 3, condition: 'poor', vendorName: 'HP India', status: 'under_repair',
})
const laptop2Assignment = await AssetAssignment.create({
    assetID: laptop2._id, employeeID: emp.EMP0003._id, organizationID: orgId,
    issuedAt: daysAgo(200), issuedByModel: 'System', issueCondition: 'good',
    acknowledgedAt: daysAgo(199), acknowledgementMethod: 'portal',
    returnedAt: daysAgo(10), returnedToModel: 'HumanResources', returnCondition: 'poor',
    returnNote: 'Screen cracked — accidental drop reported by employee',
    status: 'damaged', recoveryAmount: 8000, recoveryStatus: 'pending',
    recoveryReason: 'Screen replacement cost — accidental drop',
})
laptop2.currentAssignmentID = null // already returned — no open assignment
await laptop2.save()
console.log('Ashu Singh damaged-laptop assignment:', laptop2Assignment._id.toString())

// 3) General inventory realism — a spread of statuses/categories so the register/ledger
// don't look sparse, and one warranty-expiring-soon asset to exercise that badge.
const phone = await createAsset({
    categoryCode: 'mobile_device', name: 'iPhone 13', make: 'Apple', model: 'iPhone 13',
    serialNumber: 'IMEI-350123456789012', purchaseCost: 55000, purchaseDaysAgo: 340, warrantyDays: 20,
    depreciationYears: 2, condition: 'good', vendorName: 'Apple India Reseller',
})
await assignAsset(phone, emp.EMP0002._id, { issuedDaysAgo: 330 })

const chair = await createAsset({
    categoryCode: 'furniture', name: 'Ergonomic Office Chair', make: 'Featherlite', model: 'Zure',
    serialNumber: '', purchaseCost: 12500, purchaseDaysAgo: 500, warrantyDays: null,
    depreciationYears: 7, condition: 'good', vendorName: 'Featherlite Furniture',
})
await assignAsset(chair, emp.EMP0007._id, { issuedDaysAgo: 480 })

await createAsset({
    categoryCode: 'tools_equipment', name: 'Digital Multimeter', make: 'Fluke', model: '117',
    serialNumber: 'FLK117-2291', purchaseCost: 8500, purchaseDaysAgo: 60, warrantyDays: 700,
    depreciationYears: 5, condition: 'new', vendorName: 'Fluke Corporation India',
    status: 'in_stock',
})

await createAsset({
    categoryCode: 'it_equipment', name: 'MacBook Air M2', make: 'Apple', model: 'MacBook Air M2',
    serialNumber: 'MBA-M2-771029', purchaseCost: 115000, purchaseDaysAgo: 15, warrantyDays: 1080,
    depreciationYears: 3, condition: 'new', vendorName: 'Apple India Reseller',
    status: 'in_stock',
})

const retiredLaptop = await createAsset({
    categoryCode: 'it_equipment', name: 'Lenovo ThinkPad T480', make: 'Lenovo', model: 'ThinkPad T480',
    serialNumber: 'TP480-99110', purchaseCost: 45000, purchaseDaysAgo: 1500, warrantyDays: -900,
    depreciationYears: 3, condition: 'poor', vendorName: 'Lenovo India', status: 'retired',
})
retiredLaptop.retiredAt = daysAgo(90)
retiredLaptop.retiredReason = 'End of life — replaced with MacBook Air M2'
await retiredLaptop.save()

console.log('── Building Anjali Mehta\'s resignation + exit checklist (§A4.1 live demo) ──')
let anjaliResignation = await Resignation.findOne({ employee: emp.EMP0004._id })
if (!anjaliResignation) {
    anjaliResignation = await Resignation.create({
        employee: emp.EMP0004._id, organizationID: orgId,
        submittedDate: daysAgo(16), proposedLastDay: daysFromNow(14), confirmedLastDay: daysFromNow(14),
        noticePeriodDays: 30, noticePeriodWaived: false,
        reason: 'Better Opportunity', reasonDetails: 'Moving to a senior role at another company',
        status: 'Accepted',
    })
}
// Own checklist wholly by this script (unlike Ashu Singh's, which pre-existed) — rebuilt on
// every re-run since the Asset/AssetAssignment docs it binds to were just recreated above
// with fresh _ids, so a checklist left over from a prior run would bind to now-deleted rows.
await ExitChecklist.deleteOne({ resignation: anjaliResignation._id })
const anjaliItems = await bindOpenAssetAssignmentsToChecklistItems(
    DEFAULT_CHECKLIST_ITEMS.map((i) => ({ ...i, status: 'Pending' })),
    emp.EMP0004._id, orgId,
)
const anjaliChecklist = await ExitChecklist.create({
    employee: emp.EMP0004._id, resignation: anjaliResignation._id, organizationID: orgId,
    items: anjaliItems, overallStatus: 'Pending',
})
const boundItems = anjaliChecklist.items.filter((i) => i.assetAssignmentIDs?.length)
console.log(`Anjali Mehta checklist bound ${boundItems.length} item(s) to open assets:`, boundItems.map((i) => i.itemName))

console.log('── Recalculating Ashu Singh\'s existing Draft F&F (§A4.3 live demo) ──')
const { ffs: ashuFFS } = await calculateAndSaveFFS(String((await Resignation.findOne({ employee: emp.EMP0003._id }))._id))
console.log('Ashu Singh F&F deductions after recalculation:')
for (const d of ashuFFS.deductions) console.log(`  - ${d.type}: ₹${d.amount}  (${d.description})`)
console.log('assetRecoveryAssignmentIDs:', ashuFFS.assetRecoveryAssignmentIDs)

console.log('\n✅ Seed complete.')
console.log('Verify in the UI:')
console.log('1. Org filter (topbar) → pick "All Organizations" then re-pick it again — should no longer clear to empty (combobox.jsx fix).')
console.log('2. Admin/HR → Assets → Asset Register: 8 assets across categories/statuses for Test Organization.')
console.log('3. Admin/HR → Assets → Custody Ledger: Anjali Mehta (laptop+access card, open), Test Manager (phone), Leave Testing (chair).')
console.log('4. Resignation Management → Test Organization → Anjali Mehta → Process Exit: "Laptop / Desktop Returned" and the two access-card items show an amber "pending asset" badge; ticking one opens the inline return panel.')
console.log('5. Resignation Management → Ashu Singh → Process Exit → F&F Review: deductions now include "Asset Recovery — HP440G9-55291..." alongside "Loan Recovery".')

process.exit(0)
