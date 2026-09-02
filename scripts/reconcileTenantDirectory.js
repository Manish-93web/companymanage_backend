// Rebuild the single-domain login directory (identifier → dedicated tenant).
//
// Run manually after bulk user changes, or on a schedule (cron / PM2 cron):
//   node scripts/reconcileTenantDirectory.js
//   npm run directory:reconcile
//
// Must run against the CONTROL-PLANE database (ems_saint) — it reads the
// TenantRegistry there and opens each dedicated tenant DB to index its users.
import mongoose from 'mongoose'
import dotenv from 'dotenv'
import { reconcileTenantDirectory } from '../utils/tenantDirectory.js'

dotenv.config()

const run = async () => {
    if (!process.env.MONGODB_URI) {
        console.error('[directory:reconcile] MONGODB_URI (control plane) is required.')
        process.exit(1)
    }
    await mongoose.connect(process.env.MONGODB_URI)
    const result = await reconcileTenantDirectory()
    console.log('[directory:reconcile] done:', JSON.stringify(result))
    await mongoose.connection.close()
    process.exit(0)
}

run().catch(async (err) => {
    console.error('[directory:reconcile] FATAL:', err?.message || err)
    try { await mongoose.connection.close() } catch { /* ignore */ }
    process.exit(1)
})
