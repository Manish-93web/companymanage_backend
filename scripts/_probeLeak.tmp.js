// READ-ONLY: does Raksha Bandhan (on the named "Setting Staff" calendar) leak into a
// Sales employee's (org-default-path) resolved holiday list for August 2026?
import 'dotenv/config'
import mongoose from 'mongoose'
import { Employee } from '../models/Employee.model.js'
import '../models/Department.model.js'
import { buildHolidayIndex } from '../utils/holidayResolver.js'

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI)

    // A known Sales employee under Kanpeki Group's tree (Indebo Care LLP), per the user's
    // own Preview dump — matchedOn: "Organization default".
    const emp = await Employee.findOne({ firstname: 'Anil', lastname: 'Suresh Waghmare' })
        .select('_id firstname lastname organizationID department designation workLocation')
        .populate('department', 'name')
        .lean()
    console.log('Employee:', emp?.firstname, emp?.lastname, '| dept:', emp?.department?.name, '| org:', emp?.organizationID?.toString())

    const rangeStart = new Date(Date.UTC(2026, 7, 1))
    const rangeEnd = new Date(Date.UTC(2026, 7, 31, 23, 59, 59, 999))
    const index = await buildHolidayIndex([emp], rangeStart, rangeEnd)

    const list = index.listFor(emp._id)
    console.log('\nResolved holiday list for August 2026 (' + list.length + ' entries):')
    for (const h of list) {
        console.log(`  ${h.date.toISOString().slice(0, 10)}  "${h.name}"  calendarID=${h.calendarID || 'null'}  isRestricted=${h.isRestricted}`)
    }

    const resolution = index.resolutionFor(emp._id)
    console.log('\nResolution detail:', JSON.stringify(resolution, null, 2))

    const raksha = list.find(h => h.name === 'Raksha Bandhan')
    console.log('\n>>> Raksha Bandhan present in this Sales employee\'s list?', !!raksha)

    // Also check what mandatoryStampsFor / holidayOn says for Aug 28 specifically —
    // this is exactly what the Attendance controller's isHoliday check reads.
    const aug28 = new Date(Date.UTC(2026, 7, 28))
    console.log('isHoliday(emp, Aug 28 2026)?', index.isHoliday(emp._id, aug28))
    console.log('holidayOn(emp, Aug 28 2026):', index.holidayOn(emp._id, aug28)?.name || null)

    await mongoose.disconnect()
}
run().catch(e => { console.error('PROBE FAILED:', e.message, e.stack); process.exit(1) })
