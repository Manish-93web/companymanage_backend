import 'dotenv/config';
import mongoose from 'mongoose';
import { Organization } from '../models/Organization.model.js';
import { Employee } from '../models/Employee.model.js';

async function main() {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log('Connected to', mongoose.connection.name);

    const ncr = await Organization.findOne({ name: /tweak ncr/i }).lean();
    console.log('\nTweak NCR org doc:', ncr && {
        _id: ncr._id.toString(), name: ncr.name, parentOrganization: ncr.parentOrganization,
    });

    if (!ncr) { await mongoose.disconnect(); return; }

    const children = await Organization.find({ parentOrganization: ncr._id }).lean();
    console.log('\nDirect children (by parentOrganization field):', children.map(c => ({ _id: c._id.toString(), name: c.name, parentOrganization: String(c.parentOrganization) })));

    const empCountSelf = await Employee.countDocuments({ organizationID: ncr._id });
    console.log('\nEmployees directly on Tweak NCR itself:', empCountSelf);

    for (const c of children) {
        const n = await Employee.countDocuments({ organizationID: c._id });
        console.log(`Employees on child "${c.name}" (${c._id}):`, n);
    }

    await mongoose.disconnect();
}

main().catch(e => { console.error(e); process.exit(1); });
