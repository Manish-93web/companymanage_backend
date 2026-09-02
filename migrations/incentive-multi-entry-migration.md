# Incentive Collection — Multi-Entry Index Migration (2026-08-20)

## Context

`IncentiveType` gained `allowMultipleEntriesPerMonth` (default `false`) so a type can be logged
more than once in a month — e.g. weekly commission entries that all settle into one monthly
payslip line. The `Incentive` unique index changed:

- **Before:** `{ employee: 1, month: 1, year: 1, incentiveTypeName: 1 }` (unique)
- **After:** `{ employee: 1, month: 1, year: 1, incentiveTypeName: 1 }` (NOT unique — a plain
  query index)

"One entry per type per month" for types WITHOUT `allowMultipleEntriesPerMonth` is now enforced
in `Incentive.controller.js` (a `findOne`-before-write check / upsert-by-composite-key) instead
of a DB constraint, so existing types keep today's overwrite-on-resubmit behavior unchanged while
opted-in types can hold several rows in one month.

Mongoose does NOT auto-drop old indexes. On existing deployments the old unique index will still
be enforced, blocking legitimate multi-entry writes for any type that turns
`allowMultipleEntriesPerMonth` on.

## One-time migration (run once per deployed environment)

### Option 1 — via MongoDB shell (recommended for production)

```javascript
use hrms_db   // or whatever your DB name is

// 1. Confirm the old unique index exists
db.incentives.getIndexes()
// Look for: { "employee": 1, "month": 1, "year": 1, "incentiveTypeName": 1 } with unique:true

// 2. Drop it
db.incentives.dropIndex("employee_1_month_1_year_1_incentiveTypeName_1")

// 3. Confirm the new non-unique index is building (Mongoose creates it on first connect)
db.incentives.getIndexes()
// Should now show the same key pattern WITHOUT unique:true
```

If the new index hasn't been created yet, build it manually:

```javascript
db.incentives.createIndex(
  { employee: 1, month: 1, year: 1, incentiveTypeName: 1 },
  { name: "employee_1_month_1_year_1_incentiveTypeName_1" }
)
```

### Option 2 — via Node script (dev/staging)

```javascript
// Run once: node scripts/migrate-incentive-multi-entry-index.js
import mongoose from 'mongoose'
import { Incentive } from '../models/Incentive.model.js'

await mongoose.connect(process.env.MONGO_URI)
try {
    await Incentive.collection.dropIndex("employee_1_month_1_year_1_incentiveTypeName_1")
    console.log("Old unique index dropped")
} catch (e) {
    if (e.codeName === 'IndexNotFound') console.log("Old index not present — fresh DB")
    else throw e
}
await Incentive.syncIndexes()
console.log("Indexes synced:", await Incentive.collection.getIndexes())
await mongoose.disconnect()
```

### Option 3 — dev only (acceptable data loss)

```javascript
db.incentives.drop()   // Mongoose will rebuild the collection + correct indexes on first write
```

## Rollback

If this causes problems and you need to revert:

```javascript
db.incentives.dropIndex("employee_1_month_1_year_1_incentiveTypeName_1")
db.incentives.createIndex(
  { employee: 1, month: 1, year: 1, incentiveTypeName: 1 },
  { unique: true, name: "employee_1_month_1_year_1_incentiveTypeName_1" }
)
```

…then deploy the previous version of `Incentive.model.js` and `Incentive.controller.js` (the
`allowMultipleEntriesPerMonth: true` write path would start failing with duplicate-key errors —
make sure no `IncentiveType` has that flag on before rolling back, or turn it off first).

## Verification

```javascript
// A type WITHOUT allowMultipleEntriesPerMonth, same employee/month/type twice — second write
// should UPDATE the first record (upsert), not create a second one — unchanged from before.

// A type WITH allowMultipleEntriesPerMonth, same employee/month/type twice — should now succeed
// as two separate documents:
db.incentives.insertOne({ employee: ObjectId("..."), organizationID: ObjectId("..."), month: 11, year: 2026, amount: 3000, incentiveTypeName: "Sales Commission", isTaxable: true, createdByType: "HR", createdById: ObjectId("...") })
db.incentives.insertOne({ employee: ObjectId("..."), organizationID: ObjectId("..."), month: 11, year: 2026, amount: 2500, incentiveTypeName: "Sales Commission", isTaxable: true, createdByType: "HR", createdById: ObjectId("...") })
// Both should succeed — no E11000 duplicate key error.
```
