import 'dotenv/config'
import mongoose from 'mongoose'
await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15000 })
const db = mongoose.connection.db
const emp = await db.collection('employees').findOne({ empCode: 'BPFT067' })
const all = await db.collection('salaries').find({ employee: emp._id }).toArray()
const sets = await db.collection('salarysets').find({}).project({name:1,calcType:1,baseType:1}).toArray()
const byId = new Map(sets.map(s=>[String(s._id),s]))
console.log(`Salary documents for BPFT067: ${all.length}`)
for (const s of all) {
  console.log(`\n  _id=${s._id}  org=${s.organizationID}  month=${s.month??'-'} year=${s.year??'-'}  totalSalary=${s.totalSalary}  netpay=${s.netpay}`)
  console.log(`     createdAt=${s.createdAt?.toISOString?.().slice(0,19)}  updatedAt=${s.updatedAt?.toISOString?.().slice(0,19)}`)
  for (const l of s.salarySets||[]) {
    const c = byId.get(String(l.set))
    console.log(`     ${String(c?.name).padEnd(24)} ${String(c?.calcType).padEnd(11)} value=${String(l.value).padEnd(9)} amount=${String(l.amount).padEnd(9)} valueIsAmount=${l.valueIsAmount===undefined?'(ABSENT)':l.valueIsAmount}`)
  }
}
await mongoose.disconnect(); process.exit(0)
