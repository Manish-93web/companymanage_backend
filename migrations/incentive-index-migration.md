# Incentive Collection — Index Migration (2026-04-20)

## Context

The `Incentive` schema changed to allow multiple incentives per employee per month — one record per `incentiveTypeName`. The unique index changed:

- **Before:** `{ employee: 1, month: 1, year: 1 }` (unique)
- **After:** `{ employee: 1, month: 1, year: 1, incentiveTypeName: 1 }` (unique)

Mongoose does NOT auto-drop old indexes. On existing deployments the old 3-key unique index will still be enforced, blocking legitimate new writes (two records for same employee/month/year but different types).

## One-time migration (run once per deployed environment)

### Option 1 — via MongoDB shell (recommended for production)

```javascript
use hrms_db   // or whatever your DB name is

// 1. Confirm the old index exists
db.incentives.getIndexes()
// Look for: { "employee": 1, "month": 1, "year": 1 } with unique:true

// 2. Drop it
db.incentives.dropIndex("employee_1_month_1_year_1")

// 3. Confirm the new 4-key index is building (Mongoose should have created it on first connect)
db.incentives.getIndexes()
// Should now show: { "employee": 1, "month": 1, "year": 1, "incentiveTypeName": 1 } with unique:true
```

If the new index hasn't been created yet (Mongoose couldn't because the conflicting one existed), build it manually:

```javascript
db.incentives.createIndex(
  { employee: 1, month: 1, year: 1, incentiveTypeName: 1 },
  { unique: true, name: "employee_1_month_1_year_1_incentiveTypeName_1" }
)
```

### Option 2 — via Node script (dev/staging)

```javascript
// Run once: node scripts/migrate-incentive-index.js
import mongoose from 'mongoose'
import { Incentive } from '../models/Incentive.model.js'

await mongoose.connect(process.env.MONGO_URI)
try {
    await Incentive.collection.dropIndex("employee_1_month_1_year_1")
    console.log("Old index dropped")
} catch (e) {
    if (e.codeName === 'IndexNotFound') console.log("Old index not present — fresh DB")
    else throw e
}
await Incentive.syncIndexes()
console.log("Indexes synced:", await Incentive.collection.getIndexes())
await mongoose.disconnect()
```

### Option 3 — dev only (acceptable data loss)

If the database is empty / has only test data, just drop the collection:

```javascript
db.incentives.drop()   // Mongoose will rebuild the collection + correct indexes on first write
```

## Backfilling legacy records

Pre-existing Incentive documents have no `incentiveTypeName` (empty string `""`). Under the new unique index, you can still have ONE legacy record per (employee, month, year) because empty string is a valid distinct key. New records with actual type names will coexist fine.

**Optional backfill** to tag legacy records as the "Other" type:

```javascript
db.incentives.updateMany(
    { $or: [{ incentiveTypeName: { $exists: false } }, { incentiveTypeName: "" }] },
    { $set: { incentiveTypeName: "Other", isTaxable: true } }
)
```

Only needed if you want legacy incentives to show up in type-filtered queries or in the payslip's per-type breakdown.

## Rollback

If the rename causes problems and you need to revert:

```javascript
db.incentives.dropIndex("employee_1_month_1_year_1_incentiveTypeName_1")
db.incentives.createIndex(
  { employee: 1, month: 1, year: 1 },
  { unique: true, name: "employee_1_month_1_year_1" }
)
```

…then deploy the previous version of the Incentive.model.js.

## Verification

After migration, the following should all work:

```javascript
// Same employee, same month, two different types — should succeed
db.incentives.insertOne({ employee: ObjectId("..."), organizationID: ObjectId("..."), month: 11, year: 2026, amount: 5000, incentiveTypeName: "Performance Bonus", isTaxable: true, createdByType: "Admin", createdById: ObjectId("...") })
db.incentives.insertOne({ employee: ObjectId("..."), organizationID: ObjectId("..."), month: 11, year: 2026, amount: 2000, incentiveTypeName: "Festival Bonus", isTaxable: true, createdByType: "Admin", createdById: ObjectId("...") })

// Same employee, same month, SAME type twice — should fail with duplicate key error
db.incentives.insertOne({ employee: ObjectId("..."), organizationID: ObjectId("..."), month: 11, year: 2026, amount: 3000, incentiveTypeName: "Performance Bonus", isTaxable: true, createdByType: "Admin", createdById: ObjectId("...") })
// E11000 duplicate key error expected
```
