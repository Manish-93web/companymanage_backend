// ─────────────────────────────────────────────────────────────────────────────
//  Demo Tenant Seeder — run all 6 in order — scripts/seedDemoTenantAll.js
// ─────────────────────────────────────────────────────────────────────────────
//  Convenience wrapper: runs seedDemoTenant.js followed by the extended seed
//  scripts, in the dependency order they require, stopping immediately if any
//  one of them fails (so you always know exactly how far it got).
//
//  USAGE: MONGODB_URI="mongodb://.../ems_tenant_demo" node scripts/seedDemoTenantAll.js
// ─────────────────────────────────────────────────────────────────────────────

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))

const SCRIPTS = [
    'seedDemoTenant.js',
    'seedDemoTenantExtended.js',
    'seedDemoTenantRequests.js',
    'seedDemoTenantRecruitmentShift.js',
    'seedDemoTenantAppraisalLetters.js',
    'seedDemoTenantLifecyclePolicyPayroll.js',
    'seedDemoTenantGaps.js',
]

const runOne = (scriptName) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(__dirname, scriptName)], { stdio: 'inherit', env: process.env })
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${scriptName} exited with code ${code}`))))
    child.on('error', reject)
})

const run = async () => {
    for (const script of SCRIPTS) {
        console.log(`\n[seedDemoTenantAll] ── Running ${script} ──`)
        await runOne(script)
    }
    console.log('\n[seedDemoTenantAll] All demo seed scripts completed successfully.')
}

run().catch((err) => {
    console.error('[seedDemoTenantAll] FATAL:', err?.message || err)
    process.exit(1)
})
