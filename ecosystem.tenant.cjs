/**
 * PM2 template for a DEDICATED tenant backend instance (Strategy B: instance-per-tenant).
 *
 * The Admin "Provision" flow normally spawns instances programmatically via
 * utils/tenantOrchestrator.js (pm2.start). This file is the equivalent for a MANUAL /
 * scripted start (when PM2 isn't driven from the app, or for re-creating an instance):
 *
 *   TENANT_CODE=ACME \
 *   TENANT_DB=ems_tenant_acme \
 *   TENANT_PORT=4101 \
 *   TENANT_OWNER_EMAIL=owner@acme.com \
 *   CLUSTER_URI="mongodb://user:pass@host:27017/ems_saint?authSource=admin" \
 *   TENANT_JWT_SECRET="<a-unique-secret>" \
 *   pm2 start ecosystem.tenant.cjs
 *
 * Each dedicated instance runs the SAME codebase against its OWN database with its OWN
 * JWT secret. Its boot seeds masters/roles into that DB and (via TENANT_OWNER_EMAIL)
 * promotes the owner HR to the Owner role.
 */
const code = process.env.TENANT_CODE || 'TENANT';
const dbName = process.env.TENANT_DB || `ems_tenant_${code.toLowerCase()}`;
const port = process.env.TENANT_PORT || '4101';
const clusterUri = process.env.CLUSTER_URI || process.env.MONGODB_URI || '';

// Swap the database segment of the cluster URI to this tenant's DB.
const mongoUri = clusterUri.replace(/(\/\/[^/]+)\/[^?]*(\?|$)/, `$1/${dbName}$2`);

module.exports = {
  apps: [
    {
      name: `digitalbrandai-tenant-${code}`,
      script: 'index.js',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      max_memory_restart: '500M',
      env: {
        NODE_ENV: process.env.NODE_ENV || 'production',
        PORT: port,
        MONGODB_URI: mongoUri,
        JWT_SECRET: process.env.TENANT_JWT_SECRET || '',
        TENANT_CODE: code,
        TENANT_OWNER_EMAIL: process.env.TENANT_OWNER_EMAIL || '',
      },
    },
  ],
};
