import 'dotenv/config';
import mongoose from 'mongoose';
await mongoose.connect(process.env.MONGODB_URI);
const { Organization } = await import('./models/Organization.model.js');
const { fetchDescendantOrganizationIds } = await import('./utils/hierarchy.js');

const GROUP = '6989a41446747214b056d8bd';
const PICKED = ["6989a54646747214b056d8cd","6989abcc5a19418ae501b656","6989a7fca2419f066d90fb30",
                "6989a7aaa2419f066d90fb1f","6989a747a2419f066d90fb01","6989ab825a19418ae501b644"];

const parent = await Organization.findById(GROUP).select('name whatsappEnabled').lean();
console.log(`PARENT: ${parent.name} -> whatsappEnabled=${parent.whatsappEnabled}`);

const desc = await fetchDescendantOrganizationIds(GROUP);
console.log(`fetchDescendantOrganizationIds -> ${desc.length} descendants (any depth)`);
console.log(`${PICKED.every(p => desc.includes(p)) ? 'PASS' : 'FAIL'}  all 6 picked ids are real descendants (security intersect would keep them)\n`);

const all = await Organization.find({ _id: { $in: desc } }).select('name whatsappEnabled status parentOrganization').lean();
for (const k of all) {
    const picked = PICKED.includes(k._id.toString());
    console.log(`  ${k.whatsappEnabled === true ? 'ON ' : 'OFF'} | ${picked ? 'picked    ' : 'not picked'} | ${String(k.status ?? '(unset)').padEnd(9)} | ${k.name}`);
}
const cascaded = all.filter(k => PICKED.includes(k._id.toString()) && k.whatsappEnabled === true).length;
console.log(`\n${cascaded === PICKED.length ? 'PASS' : 'FAIL'}  ${cascaded}/${PICKED.length} picked children now have whatsappEnabled=true`);
const bled = all.filter(k => !PICKED.includes(k._id.toString()) && k.whatsappEnabled === true);
console.log(`${bled.length === 0 ? 'PASS' : 'FAIL'}  no unpicked company was touched${bled.length ? ': ' + bled.map(b=>b.name).join(', ') : ''}`);
await mongoose.disconnect();
