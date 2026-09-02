import 'dotenv/config'
import mongoose from 'mongoose'
await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI)
await import('./models/Department.model.js')
await import('./models/Designation.model.js')
await import('./models/Organization.model.js')
const { HandleITRBulkSummary } = await import('./controllers/IncomeTaxReport.controller.js')

const ORG = '69030f8c35e719864a89ca98'
const call = (query) => new Promise((resolve) => {
  const req = { query, ORGID: null, ID: null, user: null }
  const res = { status: () => res, json: (b) => resolve(b) }
  HandleITRBulkSummary(req, res)
})

const r = await call({ allInOrg: '1', organizationID: ORG, fy: '2026-27', limit: '3' })
const m = r.meta
console.log('success:', r.success, '| rows returned:', r.data.length)
console.log('records(full):', m.records, ' matched:', m.matched, ' page:', m.page, '/', m.totalPages, ' sort:', m.sortBy, m.sortDir)
console.log('totals.tdsPaidYTD:', m.totals.tdsPaidYTD, ' totals.projectedAnnualTax:', m.totals.projectedAnnualTax)
console.log('\nmonthly (company-wide):')
for (const b of m.monthly) {
  console.log(`  ${String(b.month).padStart(2)}/${b.year}  ${b.processed ? 'PROCESSED' : 'pending  '}  tds=${String(b.tds).padStart(7)}  gross=${String(b.gross).padStart(9)}  emps=${b.employeeCount}`)
}
console.log('\ntop rows by TDS:')
for (const row of r.data) console.log(`  ${row.employee.empCode}  ${row.employee.firstname} — tds=${row.tdsPaidYTD} projected=${row.projectedAnnualTax}`)

const all  = await call({ allInOrg: '1', organizationID: ORG, fy: '2026-27', all: '1' })
const pg2  = await call({ allInOrg: '1', organizationID: ORG, fy: '2026-27', limit: '3', page: '2' })
const srch = await call({ allInOrg: '1', organizationID: ORG, fy: '2026-27', search: 'sazid' })
console.log(`\nall=1 (export): ${all.data.length} rows | totals identical: ${all.meta.totals.tdsPaidYTD === m.totals.tdsPaidYTD}`)
console.log(`page 2: ${pg2.data.length} rows | records still full-set: ${pg2.meta.records === m.records}`)
console.log(`search "sazid": matched=${srch.meta.matched} | records unchanged=${srch.meta.records === m.records} | totals unchanged=${srch.meta.totals.tdsPaidYTD === m.totals.tdsPaidYTD}`)
const monthSum = m.monthly.reduce((s, b) => s + b.tds, 0)
console.log(`\nmonthly TDS sum (${monthSum}) === totals.tdsPaidYTD (${m.totals.tdsPaidYTD}): ${monthSum === Math.round(m.totals.tdsPaidYTD)}`)
await mongoose.disconnect()
