# DigitalBrandAI HRMS — Backend

Node.js + Express + MongoDB API powering the DigitalBrandAI HRMS platform: a multi-tenant, organization-tree-aware HRMS built for Indian compliance (PF / ESI / PT / TDS), salary processing, leave & attendance, appraisals, document generation, and approval workflows.

The companion React web app and the React Native mobile app (Android / iOS) consume this API.

## Tech Stack

- **Runtime:** Node.js 20.x (ES modules)
- **Framework:** Express 4
- **Database:** MongoDB via Mongoose 8
- **Realtime:** Socket.IO (live location tracking)
- **Auth:** JWT (cookie + bearer) — Admin / HR / Employee roles with permission registry
- **Email:** Brevo (SMTP + transactional API) with Mailtrap fallback
- **Scheduling:** `node-cron` for policy + notification schedulers
- **Files:** Multer uploads, `xlsx` for imports/exports, `jspdf` + Handlebars for documents
- **Docs:** Swagger (`swagger-ui-express`)

## Project Layout

```
config/          DB connection, Brevo SMTP, enums, permissions registry
controllers/    ~77 controllers (Employee, Salary, Leave, Attendance, Appraisal, FFS, ...)
models/         ~76 Mongoose models
routes/         ~72 Express routers, mounted in index.js
middlewares/    Auth (JWT), authorizePermission, tenant status, file upload
services/       DocumentGenerator, TemplateEngine, VariableResolver, schedulers
utils/          salaryEngine, statutoryEngine, leave engine, hierarchy, NotificationService, ...
sockets/        Socket.IO handlers (live location)
migrations/     One-off data migrations (legacy transfers, cross-org managers, etc.)
seed/           Admin + lookup seeders
mailtrap/       Email templates and dispatch
public/         Static assets (uploaded files, generated PDFs)
```

## Getting Started

### Prerequisites
- Node.js **20.x**
- MongoDB (local or Atlas)
- An SMTP provider (Brevo recommended) or Mailtrap for dev

### Install
```bash
npm install
```

### Environment
Create a `.env` file at the project root:

```env
# Server
PORT=4000
NODE_ENV=development

# Database
MONGODB_URI=mongodb://localhost:27017/digitalbrandai_hrms

# Auth
JWT_SECRET=replace-with-a-long-random-string
JWT_TOKEN_EXPIRATION=7d

# CORS — allowed frontends
CLIENT_LOCAL_URL=http://localhost:5173
CLIENT_LIVE_URL=https://hrms.kuexa.com
API_LIVE_URL=https://sainthrmsapi.kuexa.com

# Email (Brevo)
BREVO_HOST=smtp-relay.brevo.com
BREVO_PORT=587
BREVO_USER=
BREVO_PASS=
BREVO_API_KEY=
SENDER_EMAIL=no-reply@sainttechnologies.com
SENDER_NAME=SAINT TECHNOLOGIES

# Email (Mailtrap fallback, dev)
MAILTRAP_TOKEN=

# Initial seed admin
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=ChangeMe123!
```

### Run
```bash
npm run dev     # nodemon (auto-reload)
npm start       # production
```

API is served on `http://localhost:4000`. Swagger UI is mounted by `swagger-employee.js`.

## Common Scripts

```bash
npm run seed:admin                  # create the bootstrap admin from env
npm run seed:attendance             # seed sample attendance
npm run link:org-hr                 # link organizations to their HRs
npm run update:created-by           # backfill createdBy on legacy docs
npm run fix:employee-codes          # normalize employee codes
npm run fix:drop-empcode-index      # drop the legacy empCode index
npm run migrate:legacy-transfers    # migrate pre-refactor transfer records
```

## Architecture Notes

- **Multi-tenant org tree:** organizations form a parent/child hierarchy. `utils/hierarchy.js` does ancestor/descendant rollup — every org-scoped query goes through it.
- **Cross-org managers:** `Organization.allowCrossOrgManagers` opens the manager dropdown to the full tree; responses tag each manager with `isCrossOrg`.
- **Permissions:** `config/permissions_registry.json` + `middlewares/authorizePermission.js`. Routes use `authorize('PERMISSION_CODE')` rather than role checks.
- **Salary engine:** `utils/salaryEngine.js` is the single source of truth for gross/net/deductions. `utils/statutoryEngine.js` layers PF / ESI / PT / TDS on top. Reimbursement and arrears live in separate fields and are summed at the TOTAL SALARY footer.
- **Leave engine:** pro-rata, monthly accrual, encashment, historical-usage backfill — all in `utils/leaveCalculations.js`, `utils/leaveProRata.js`, `utils/leaveAdjustmentEngine.js`.
- **Approvals & workflows:** `utils/workflowEngine.js` + `ApprovalWorkflow` / `ApprovalDelegation` / `CrossOrgApproval` models drive every request type (leave, comp-off, WFH/OD, regularization, profile update, device, etc.).
- **Notifications:** in-app (`AppNotification`) + email; `services/notificationScheduler.js` runs reminder crons (started on boot).
- **Document generation:** `services/DocumentGenerator.service.js` + Handlebars templates → PDF (offer letters, increment letters, FFS, salary slips, etc.).
- **Live tracking:** `sockets/liveLocation.js` — mobile app pushes GPS pings; web admins subscribe via Socket.IO.

## Deployment

- `azure-pipelines.yml` defines the Azure DevOps build.
- `ecosystem.config.js` is the PM2 process file for the production host.
- Production runs behind `https://sainthrmsapi.kuexa.com`.

## Contributing

1. Branch from `main`.
2. Keep changes scoped — match conventions in the relevant controller/model/route trio.
3. Reuse the engines in `utils/` (salary, statutory, leave, hierarchy, workflow) instead of duplicating logic.
4. For any org-scoped feature, route reads/writes through `utils/hierarchy.js`.
5. Update Swagger annotations when adding/changing endpoints.
6. Open a PR with a clear summary and test plan.

## License

MIT © DigitalBrandAI
