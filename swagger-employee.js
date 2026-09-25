import swaggerJsdoc from "swagger-jsdoc";

const options = {
	definition: {
		openapi: "3.0.3",
		info: {
			title: "HRM - Employee & HR APIs",
			version: "1.0.0",
			description: "Complete REST API documentation for Employee, HR, and Admin operations",
		},
		servers: [
			{ url: "/" },
		],
		tags: [
			// ─── AUTHENTICATION ───────────────────────────────────────────────────────────────────────
			{ name: "Tenant - Dedicated DB",      description: "🗄️ Provision / migrate / route dedicated-database tenants (DigitalBrandAI Admin) + public tenant resolve" },
				{ name: "Auth - Employee",            description: "🔐 Employee login, logout, password reset, email verification, and session check" },
			{ name: "Auth - HR",                  description: "🔐 HR login, logout, session check, and OTP verification" },
			{ name: "Auth - Admin",               description: "🔐 Super-admin login, logout, and session check" },

			// ─── EMPLOYEE ─────────────────────────────────────────────────────────────────────────────
			{ name: "Employee",                   description: "👤 Employee self-service: view own profile, leave balances, and shift info" },
			{ name: "Employee Operations",        description: "👤 HR operations on employees: create, update, delete, reset passwords" },
			{ name: "Employee - Admin",           description: "👤 Admin-level employee management: bulk create, transfer, leave balance updates" },
			{ name: "Employee Documents",         description: "📎 Per-employee KYC / statutory / education / experience documents: upload, list, verify, expiry alerts" },
			{ name: "Employee Shifts",            description: "👤 Assign and manage shifts for individual employees" },

			// ─── ATTENDANCE ───────────────────────────────────────────────────────────────────────────
			{ name: "Attendance - Employee",      description: "📍 Employee check-in, check-out, attendance status and history" },
			{ name: "Attendance - Admin",         description: "📍 HR/Admin: view, correct, and bulk-import attendance records" },
			{ name: "Attendance - Reports",       description: "📍 Monthly attendance report and analytics for HR / Admin / Manager" },
			{ name: "Biometric",                  description: "🔒 Biometric-device attendance: JSON webhook (devices/gateways), native ZKTeco/eSSL ADMS push, and HR/Admin device monitor + user-sync. Device endpoints are machine-to-machine (device key / serial), NOT the user JWT." },

			// ─── LEAVES ───────────────────────────────────────────────────────────────────────────────
			{ name: "Leave",                      description: "🏖️ Leave management: apply, approve, reject, and track leave requests" },
			{ name: "Leave - Employee",           description: "🏖️ Employee self-service: apply for leave, view balance and history" },
			{ name: "Leave - Admin",              description: "🏖️ HR/Admin: manage all leaves, carry-forward, type changes, half-day checks" },
			{ name: "Leave Type",                 description: "🏖️ Configure leave types (paid, unpaid, sick, casual, comp-off, etc.)" },
			{ name: "Leave Encashment",           description: "💵 Convert unused leave balance to cash — manual or year-end; per-day rate from salary engine" },
			{ name: "Leave Plans",                description: "📋 Bundle leave types into reusable plans with per-cohort overrides + declarative assignment rules" },
			{ name: "Leave Adjustments",          description: "🔧 Audit-first event log for manual leave-balance grants/deductions + bulk import + all-or-nothing validation" },
			{ name: "Leave Historical Usage",     description: "📅 Back-dated approved Leave rows for migrating pre-system consumption; full CRUD + bulk + repair endpoints" },
			{ name: "Lookups",                    description: "🗂️ Generic dynamic-enum store scoped by `domain` — reasons, units, operators, etc." },

			// ─── LOANS ────────────────────────────────────────────────────────────────────────────────
			{ name: "Loans",                      description: "💰 Full loan lifecycle: apply, approve/reject, disburse, EMI tracking, foreclosure, eligibility check, and PDF statements" },
			{ name: "Loan - Admin",               description: "💰 HR/Admin loan actions: create, approve, update, skip/mark EMI, extra recovery, partial EMI, disburse, foreclose" },
			{ name: "Loan - Employee",            description: "💰 Employee loan self-service: apply, view own loans, cancel pending application" },
			{ name: "Loan - Manager",             description: "💰 Manager: approve or reject team member loan applications" },

			// ─── SALARY & PAYROLL ─────────────────────────────────────────────────────────────────────
			{ name: "Salary",                     description: "💵 View and manage employee salary records" },
			{ name: "Salary Set",                 description: "💵 Configure salary structures (CTC components and deductions)" },
			{ name: "Salary Calculation",         description: "💵 Run monthly payroll and salary calculations (incl. Hold / Release / Bulk-Hold workflow)" },
			{ name: "Salary Revision",            description: "💵 CTC revision workflow — request, approve, reject. Mid-month hikes auto-prorate at calc time" },
			{ name: "Variable Pay",               description: "💵 Incentive types catalog (credits + debits) + per-employee Incentive records + bulk apply" },

			// ─── SHIFTS ───────────────────────────────────────────────────────────────────────────────
			{ name: "Shift Management",           description: "🕐 Create and manage shift templates, schedules, and assignments" },
			{ name: "Shift Schedule",             description: "🕐 View and plan shift calendars for employees" },
			{ name: "Shift Swap",                 description: "🕐 Employee shift swap requests and approval workflow" },
			{ name: "Shift Swap Requests",        description: "🕐 Admin/HR view of all shift swap requests across the organization" },
			{ name: "Working Hours",              description: "🕐 Configure working hour rules and overtime thresholds" },

			// ─── REQUESTS ─────────────────────────────────────────────────────────────────────────────
			{ name: "Request",                    description: "📋 HR requests: regularization, WFH, OD, and other general requests" },
			{ name: "Request - Admin",            description: "📋 Admin view of all HR requests across the organization" },
			{ name: "WFH / OD Requests",          description: "📋 Work-from-home and on-duty request management" },
			{ name: "Regularization Requests",    description: "📋 Attendance regularization request workflow" },
			{ name: "Comp-Off",                   description: "📋 Compensatory off — earning and balance management" },
			{ name: "Comp-Off Request",           description: "📋 Employee comp-off redemption requests" },

			// ─── APPRAISALS ───────────────────────────────────────────────────────────────────────────
			{ name: "Appraisal - Templates",      description: "⭐ Create and manage appraisal form templates (KRA/KPI definitions)" },
			{ name: "Appraisal - Cycles",         description: "⭐ Manage appraisal cycles: create, activate, close, normalize scores, and calibrate" },
			{ name: "Appraisal - Reviews",        description: "⭐ Self-assessment, manager review submission, and individual appraisal records" },
			{ name: "Appraisal - Admin",          description: "⭐ HR/Admin: approve, reject, bulk-approve appraisals, and pay bonuses" },
			{ name: "Performance - Goals",        description: "⭐ Per-employee goals / OKRs: create, track progress, cascade, and score into an appraisal" },
			{ name: "Performance - Feedback",     description: "⭐ Continuous feedback notes and 1:1 meeting records, auto-linked to the appraisal cycle covering their date" },
			{ name: "Performance - 360°",         description: "⭐ Peer / subordinate / skip-level review: nominate reviewers, answer invitations, and read the aggregated panel" },
			{ name: "Performance - PIP",          description: "⭐ Performance Improvement Plans: SMART objectives, a fixed window, check-ins and a recorded outcome" },
			{ name: "Engagement - Recognition",   description: "⭐ Peer recognition wall: give kudos, react, and (HR) moderate" },
			{ name: "Engagement - Pulse",         description: "⭐ Pulse surveys and eNPS: short recurring surveys with anonymous, aggregated results" },
			{ name: "Appraisal - Reports",        description: "⭐ Appraisal analytics: department-wise, rating distribution, increment impact, salary revision, and more" },
			{ name: "Appraisal - Letters",        description: "⭐ Increment letters and salary revision documents for employees" },

			// ─── HR REPORTS ───────────────────────────────────────────────────────────────────────────
			{ name: "HR Reports",                 description: "📊 HR analytics: headcount, salary register, leave trends, LOP analysis, overtime, WFH ratios, comp-off, encashment, and more" },

			// ─── EMPLOYEE REPORT ──────────────────────────────────────────────────────────────────────────
			{ name: "Employee Report",            description: "👤 Per-employee 360° report — salary history, attendance, daily log, leaves, shifts, statutory (PF/ESI/PT/TDS), and employment journey" },

			// ─── LOCATION & VISIT TRACKING ────────────────────────────────────────────────────────────
			{ name: "Location Tracking",          description: "🗺️ Real-time employee location: submit GPS pings (REST fallback), view live positions, and query movement routes" },
			{
				name: "Live Location (WebSocket)",
				description: [
					"📡 **Socket.IO** real-time channel for live employee tracking (alongside the REST `/location-tracking/ping` fallback).",
					"",
					"**Connect**: same host as HTTP server. Pass JWT in `auth.token`, `?token=`, or `Authorization: Bearer`.",
					"",
					"**Employee → Server events**:",
					"• `employee_join` { employeeId (ObjectId), name?, phone? } — connect. Employee must have `liveTrackingEnabled=true` and `status=Active`.",
					"• `update_location` { employeeId, latitude, longitude, speed?, heading?, accuracy? } — GPS update. Server dedupes inside a 2s window per employee.",
					"",
					"**Admin/HR → Server events**:",
					"• `admin_join` — no payload. Requires Admin / HR-Admin / HR-Manager / HR-HR token. Server immediately emits `all_locations` snapshot (HR scope: own org + descendants; Admin: all orgs).",
					"",
					"**Server → Admin events**:",
					"• `all_locations` Array<{ employeeId, name, phone, organizationID, latitude, longitude, speed, heading, accuracy, isOnline, lastUpdated }> — re-broadcast on every non-deduped update and on every disconnect.",
					"",
					"**On disconnect**: server flips the employee's `isOnline=false`, re-broadcasts.",
					"",
					"**Persistence**: every non-deduped `update_location` is also written to the `LocationTracking` collection (`source='socket'`) so history + 90-day TTL + daily route replay keep working."
				].join("\n")
			},
			{ name: "Client Locations",           description: "🗺️ Manage client site zones, assign employees, toggle live tracking, and auto-detect current zone" },
			{ name: "Visit Tracking - Config",    description: "🗺️ Configure visit tracking rules and check-in/out policies for client sites" },
			{ name: "Visit Tracking - Schedules", description: "🗺️ Schedule and track employee visits to client locations" },
			{ name: "Visit Schedule",             description: "🗺️ View and manage scheduled client visits for employees" },

			// ─── HR PROFILES ──────────────────────────────────────────────────────────────────────────
			{ name: "HR Profiles",                description: "🧑‍💼 HR user management: view, update, delete HR accounts, and fix employee codes" },

			// ─── ORGANIZATION ─────────────────────────────────────────────────────────────────────────
			{ name: "Organization",               description: "🏢 Organization setup: onboard, update, geocode, sync hierarchy" },
			{ name: "Department",                 description: "🏢 Create and manage departments within an organization" },
			{ name: "Designation",                description: "🏢 Create and manage designations and job titles" },
			{ name: "Holiday",                    description: "🏢 Manage organization holiday calendars" },
			{ name: "Notice",                     description: "🏢 Company-wide notices and announcements" },

			// ─── ADMIN ────────────────────────────────────────────────────────────────────────────────
			{ name: "Admin",                      description: "🛠️ Super-admin: manage organizations, HR accounts, bulk imports, and system configuration" },
			{ name: "Admin - Organization",       description: "🛠️ Admin organization CRUD, geocoding, and hierarchy sync" },
			{ name: "Admin - HR Management",      description: "🛠️ Admin: create HR users, link/unlink HR to organizations, reset HR passwords" },
			{ name: "Admin - Employee Management",description: "🛠️ Admin: create and update employees across organizations" },
			{ name: "Admin - Bulk Imports",       description: "🛠️ Bulk import employees, salaries, attendance, leave balances, and incentives via Excel" },
			{ name: "Admin - Department",         description: "🛠️ Admin department and designation CRUD operations" },
			{ name: "Admin - Salary",             description: "🛠️ Admin view of all salary records across organizations" },
			{ name: "Admin - Leave",              description: "🛠️ Admin view of all leave records and leave types" },
			{ name: "Admin - Sidebar",            description: "🛠️ Configure sidebar navigation menus per role (GET and PUT)" },
			{ name: "Admin - Reports",            description: "🛠️ Admin-level cross-organization reports and data views" },
			{ name: "Admin - Data Views",         description: "🛠️ Admin data views: attendance, salary, requests, notices, leave balances" },
			{ name: "Admin - Imports",            description: "🛠️ Admin import utilities" },
			{ name: "Plans & Subscriptions",      description: "💳 DigitalBrandAI super-admin: dynamic plan catalog — features, monthly quotas (WhatsApp/Email/SMS/Storage), gauge limits, onboard defaults, + per-org usage" },

			// ─── OTHER ────────────────────────────────────────────────────────────────────────────────
			{ name: "Dashboard",                  description: "📈 Employee and manager dashboard summary data" },
			{ name: "Manager",                    description: "👔 Manager-specific operations: team views, approvals, and team management" },
			{ name: "Manager Dashboard",          description: "👔 Manager dashboard: team attendance, pending requests, and KPIs" },
			{ name: "Deputation",                 description: "🔄 Manage employee deputation and inter-department assignments" },
			{ name: "Resignation",                description: "👋 Employee resignation requests and HR approval workflow" },
			{ name: "Exit Checklist",             description: "👋 Employee exit checklist and clearance management" },
			{ name: "Full & Final Settlement",    description: "👋 Final settlement calculations and processing for exiting employees" },
			{ name: "Generate Request",           description: "⚙️ System-generated requests such as auto-regularization" },
			{ name: "Logs",                       description: "📝 Audit logs and system activity tracking" },
			{ name: "Excel Import",               description: "📥 Excel-based bulk data import utilities" },
			{ name: "Import",                     description: "📥 Data import operations" },

			// ─── POLICY ───────────────────────────────────────────────────────────────────────────────
			{ name: "Policy",                     description: "📄 Company policy lifecycle: create, review, approve, publish, archive, and employee acknowledgment" },

			// ─── PROFILE UPDATE REQUESTS ──────────────────────────────────────────────────────────────
			{ name: "Profile Update Requests",    description: "✏️ Employee self-service profile edits with manager/HR approval workflow" },

			// ─── PROBATION ────────────────────────────────────────────────────────────────────────────
			{ name: "Probation",                  description: "🎓 Probation management: initiate, confirm, extend, or terminate during probation period" },

			// ─── STATUTORY CONFIG ─────────────────────────────────────────────────────────────────────
			{ name: "Statutory Config",           description: "⚖️ Configure PF, ESI, Professional Tax (PT), and TDS settings per organization" },

			// ─── UNIFIED AUTH ─────────────────────────────────────────────────────────────────────────
			{ name: "Unified Auth",               description: "🔐 Single login endpoint for all roles + admin impersonation" },

			// ─── CONFIG ───────────────────────────────────────────────────────────────────────────────
			{ name: "Config",                     description: "⚙️ Shared enum values and configuration constants for frontend dropdowns (single source of truth)" },

			// ─── ATTENDANCE HEATMAP ───────────────────────────────────────────────────────────────────
			{ name: "Attendance Heatmap",         description: "📍 Attendance heatmap grid — daily presence/absence matrix per employee for HR and Admin" },

			// ─── BANK FILE EXPORT ─────────────────────────────────────────────────────────────────────
			{ name: "Bank File Export",           description: "🏦 Generate payroll bank transfer files (CSV/XLSX) for disbursement processing" },

			// ─── NOTIFICATIONS ────────────────────────────────────────────────────────────────────────
			{ name: "Notifications",              description: "🔔 App notifications: announcements, system alerts, What's New, and guided tour tracking. Mobile push (FCM) is delivered via the existing Device Change Request flow — see Generate Request endpoints." },

			// ─── KIOSK ────────────────────────────────────────────────────────────────────────────────
			{ name: "Kiosk",                      description: "🖥️ Public kiosk endpoints for attendance terminals — no authentication required" },

			// ─── ARREARS ──────────────────────────────────────────────────────────────────────────────
			{ name: "Arrears",                    description: "💰 Salary arrear management: auto-generated and manual arrear records added at payroll time" },

			// ─── TAX DECLARATION ─────────────────────────────────────────────────────────────────────
			{ name: "Tax Declaration",            description: "📋 Employee investment declarations and proof submission for TDS calculation" },

			// ─── REIMBURSEMENT ────────────────────────────────────────────────────────────────────────
			{ name: "Reimbursement",              description: "💳 Expense reimbursement workflow: create, submit, manager approve, HR process" },

			// ─── REIMBURSEMENT CATEGORY ───────────────────────────────────────────────────────────────
			{ name: "Reimbursement Category",     description: "💳 Configure reimbursement categories (Travel, Medical, etc.) with limits and receipt requirements" },

			// ─── APPROVAL WORKFLOW ────────────────────────────────────────────────────────────────────
			{ name: "Approval Workflow",          description: "⚙️ Dynamic multi-step approval workflow engine: define workflows, track instances, and take approval actions" },
			{ name: "Unified Approval Inbox",     description: "📥 Single cross-module read aggregator (Leave, Reimbursement, Regularization, Visit Report, General Request, Profile Update, Loan, Salary Revision, Resignation, Custom Workflow) for Manager/HR/Admin — 'Approval Inbox' screen. Read-only: each item's Approve/Reject still goes through that module's OWN endpoint (see each item's `module` field, documented on the tag's endpoints below)." },

			// ─── TEMPLATE MANAGEMENT ──────────────────────────────────────────────────────────────────
			{ name: "Template Management",        description: "📄 HR document templates: create, version, publish, and generate documents (Offer Letter, Appointment Letter, etc.)" },

			// ─── LETTER ENGINE ────────────────────────────────────────────────────────────────────────
			{ name: "Letter Type",                 description: "📨 Configure letter types (key, label, subject, prompt fields, approval policy) — org-scoped, clone-to-override a system default" },
			{ name: "Brand Profile",               description: "🎨 Letterhead branding (logo, colours, signatory block) used when rendering issued letters" },
			{ name: "Letter Config",                description: "📨 Per-org letter numbering + signatory defaults for the Letter Engine" },
			{ name: "Letter Automation",            description: "🤖 Which letters auto-issue themselves on which lifecycle event, dry-run testing, and the run history" },
			{ name: "Letter Gallery",               description: "🖼️ Preview every letter type as it will actually print; restore a customised design back to the shipped standard" },
			{ name: "Letter",                       description: "📨 Issue, approve/reject, and materialize-to-PDF letters for employees and candidates (HR/Admin)" },
			{ name: "Letter - Employee",            description: "📨 Employee self-service: read own issued letters, e-sign/acknowledge, and fetch the PDF" },

			// ─── SYSTEM SETTINGS ──────────────────────────────────────────────────────────────────────
			{ name: "System Settings",            description: "🛠️ Permissions registry, custom roles, sidebar config, and dynamic permission assignment" },

			// ─── JOB GRADE ────────────────────────────────────────────────────────────────────────────
			{ name: "Job Grade",                  description: "🏷️ Job grade configuration: define salary bands and grade levels used in employee records" },

			// ─── TEAM MANAGEMENT ──────────────────────────────────────────────────────────────────────
			{ name: "Team Management",            description: "👥 Team CRUD, member assignment, transfers, history, and bulk import — supports multi-team-per-manager" },

			// ─── RECRUITMENT / ATS ────────────────────────────────────────────────────────────────────
			{ name: "Recruitment - Jobs",         description: "📢 Job requisitions: create, approve, publish, and manage open positions" },
			{ name: "Recruitment - Applications", description: "📢 Candidate applications against a job: pipeline stages, notes, and offers" },
			{ name: "Recruitment - Interviews",   description: "📢 Schedule interviews and record interviewer feedback" },
			{ name: "Recruitment - Talent Pool",  description: "📢 Candidate talent pool (distinct from per-job applications): searchable profile, tags/skills/rating, notes" },
			{ name: "Referral",                   description: "🤝 Employee self-service referral program: browse referable jobs, refer a candidate with resume, track own referrals" },
			{ name: "Careers Portal (Public)",    description: "🌐 Public, unauthenticated career-site endpoints: browse jobs, apply, OTP-verify, track application, respond to offer" },

			// ─── INCOME TAX REPORTS ───────────────────────────────────────────────────────────────────
			{ name: "Income Tax Reports",         description: "🧾 TDS/Form 16/24Q reporting suite for HR/Admin + employee self-service tax portal (annual computation, regime comparison, HRA exemption)" },
			{ name: "Tax Config",                 description: "🧾 Configure per-financial-year Indian tax slabs, surcharge, cess, 206AA, standard deduction, and 87A rebate" },
			{ name: "TDS Challan",                description: "🧾 Track TDS deposit challans (BSR code, CIN, deposit date) used to reconcile 24Q filings" },

			// ─── WHATSAPP ─────────────────────────────────────────────────────────────────────────────
			{ name: "WhatsApp",                   description: "💬 WhatsApp message delivery logs + Pinnacle inbound delivery-status webhook" },

			// ─── MISC ─────────────────────────────────────────────────────────────────────────────────
			{ name: "Branding",                   description: "🎨 Effective org branding (logo, colors) — walks the parent org tree for inheritance" },
			{ name: "Secure Files",               description: "🔒 Authenticated, ownership-checked delivery of sensitive uploaded documents (tax proofs, Form 16 Part A, etc.)" },
		],
		components: {
			securitySchemes: {
				bearerAuth: {
					type: "http",
					scheme: "bearer",
					bearerFormat: "JWT",
					description: "Enter JWT token"
				}
			},
			parameters: {
				TenantCodeHeader: {
					in: "header",
					name: "X-Tenant-Code",
					required: false,
					schema: { type: "string", example: "ACME" },
					description: "Dedicated-tenant routing marker. Single-domain multi-tenancy: the backend uses this to switch to the tenant's database for the request. Web + mobile clients MUST send it on EVERY request (login included) for dedicated-DB tenants — obtain it first from POST /api/v1/tenant/resolve-by-identifier (by email/mobile) or /resolve (by companyCode). Omit it for shared/pooled tenants (default control-plane DB)."
				}
			},
			schemas: {
				TenantResolvePayload: { type: "object", properties: { host: { type: "string", example: "acme.hrms.com" }, companyCode: { type: "string", example: "ACME" } } },
				TenantResolveResponse: { type: "object", properties: { success: { type: "boolean" }, isolation: { type: "string", enum: ["shared", "dedicated"] }, tenantCode: { type: "string" }, status: { type: "string" } } },
				TenantResolveByIdentifierPayload: { type: "object", required: ["identifier"], properties: { identifier: { type: "string", example: "owner@acme.com", description: "Login email OR mobile number the user typed." } } },
				TenantResolveByIdentifierResponse: { type: "object", description: "One of: shared (log in against pooled control plane); dedicated+tenantCode (set X-Tenant-Code, then log in); dedicated+needsCode (ask the user for a Company Code).", properties: { success: { type: "boolean" }, isolation: { type: "string", enum: ["shared", "dedicated"] }, tenantCode: { type: "string", example: "ACME" }, needsCode: { type: "boolean", example: true }, candidates: { type: "array", items: { type: "object", properties: { tenantCode: { type: "string" }, displayName: { type: "string" } } } } } },
				TenantOwnerPayload: { type: "object", required: ["firstname", "email", "password"], properties: { firstname: { type: "string" }, lastname: { type: "string" }, email: { type: "string", example: "owner@acme.com" }, password: { type: "string", format: "password" }, contactnumber: { type: "string" } } },
				TenantOrgPayload: { type: "object", required: ["name", "OrganizationURL", "OrganizationMail", "plan"], properties: { name: { type: "string", example: "Acme Group" }, description: { type: "string" }, OrganizationURL: { type: "string", example: "acme.com" }, OrganizationMail: { type: "string", example: "hr@acme.com" }, plan: { type: "string", example: "Enterprise" }, tenantCode: { type: "string" } } },
				TenantProvisionPayload: { type: "object", required: ["orgPayload", "ownerPayload"], properties: { orgPayload: { $ref: "#/components/schemas/TenantOrgPayload" }, ownerPayload: { $ref: "#/components/schemas/TenantOwnerPayload" }, dbName: { type: "string", example: "ems_tenant_acme" }, host: { type: "string", example: "acme.hrms.com" } } },
				TenantStatusPayload: { type: "object", properties: { status: { type: "string", enum: ["active", "suspended", "provisioning"] }, displayName: { type: "string" }, host: { type: "string" }, instanceBaseURL: { type: "string" }, instancePort: { type: "number" }, notes: { type: "string" } } },
				TenantResetPasswordPayload: { type: "object", required: ["newPassword"], properties: { newPassword: { type: "string", format: "password", minLength: 6 } } },
				TenantOwnerUpdatePayload: { type: "object", properties: { firstname: { type: "string" }, lastname: { type: "string" }, email: { type: "string" }, contactnumber: { type: "string" } } },
				TenantMigratePayload: { type: "object", required: ["rootOrgId"], properties: { rootOrgId: { type: "string" }, dbName: { type: "string" }, host: { type: "string" }, force: { type: "boolean" }, dryRun: { type: "boolean" } } },
				EmployeeSnapshotResponse: {
					type: "object",
					description: "Response of GET /api/v1/manager/employee-snapshot. `data` is one object per resolved employee; section keys (info/attendance/performance) appear only when requested via `sections`.",
					properties: {
						success: { type: "boolean" },
						data: {
							type: "array",
							items: {
								type: "object",
								properties: {
									employeeID:   { type: "string" },
									empCode:      { type: "string" },
									name:         { type: "string" },
									relationship: { type: "string", enum: ["primary", "matrix", "self"], description: "primary = manager has approval authority; matrix = dotted-line/read-only; self = the manager's own record" },
									info: {
										type: "object",
										description: "Curated profile (auth secrets excluded). Present when `sections` includes `info`.",
										properties: {
											firstname: { type: "string" }, lastname: { type: "string" },
											email: { type: "string" }, contactnumber: { type: "string" },
											role: { type: "string" }, status: { type: "string" },
											separationStatus: { type: "string" }, probationStatus: { type: "string", nullable: true }, employmentType: { type: "string" },
											department:  { type: "object", nullable: true, description: "Populated { _id, name }" },
											designation: { type: "object", nullable: true, description: "Populated { _id, name }" },
											jobGrade:    { type: "object", nullable: true, description: "Populated { _id, name }" },
											organization: { type: "object", nullable: true, description: "Populated { _id, name, shortName }" },
											currentShift: { type: "object", nullable: true, description: "Populated { _id, shiftName, startTime, endTime }" },
											reportingManagers: { type: "array", items: { type: "object" }, description: "Populated [{ _id, firstname, lastname, empCode }]" },
											matrixManagers:    { type: "array", items: { type: "object" } },
											joiningDate: { type: "string", format: "date-time", nullable: true },
											confirmationDate: { type: "string", format: "date-time", nullable: true },
											dateOfBirth: { type: "string", format: "date-time", nullable: true },
											resignationDate: { type: "string", format: "date-time", nullable: true },
											lastWorkingDay: { type: "string", format: "date-time", nullable: true },
											gender: { type: "string" }, maritalStatus: { type: "string" }, bloodGroup: { type: "string" },
											nationality: { type: "string" }, fatherName: { type: "string" }, spouseName: { type: "string" },
											emergencyContact: { type: "object", properties: { name: { type: "string" }, phone: { type: "string" }, relation: { type: "string" } } },
											currentAddress:   { type: "object", nullable: true },
											permanentAddress: { type: "object", nullable: true },
											highestQualification: { type: "string" }, university: { type: "string" }, yearOfPassing: { type: "integer", nullable: true },
											bankAccountNumber: { type: "string" }, bankName: { type: "string" }, ifscCode: { type: "string" }, bankBranch: { type: "string" },
											panNumber: { type: "string" }, aadharNumber: { type: "string" }, uanNumber: { type: "string" }, epfNumber: { type: "string" }, esiNumber: { type: "string" },
											noticePeriodDays: { type: "integer" }, probationPeriodDays: { type: "integer" },
											weeklyOffs: { type: "array", items: { type: "object", properties: { day: { type: "string" }, frequency: { type: "string" } } } },
											lastlogin: { type: "string", format: "date-time", nullable: true }
										}
									},
									attendance: {
										type: "object",
										description: "Month attendance. Present when `sections` includes `attendance`.",
										properties: {
											month: { type: "integer" }, year: { type: "integer" },
											summary: {
												type: "object", nullable: true,
												properties: {
													totalWorkingDays: { type: "number" }, presentDays: { type: "number" }, halfDays: { type: "number" },
													absentDays: { type: "number" }, leaveDays: { type: "number" }, lateDays: { type: "number" },
													earlyGoingDays: { type: "number" }, overtimeHours: { type: "number" }
												}
											},
											lateDates:       { type: "array", items: { type: "string", format: "date-time" } },
											absentDates:     { type: "array", items: { type: "string", format: "date-time" } },
											earlyGoingDates: { type: "array", items: { type: "string", format: "date-time" } },
											dailyAttendance: {
												type: "array",
												description: "One entry per calendar day. Worked days carry timing fields; Holiday/Weekly-Off/Leave/Absent entries carry only status (+ leaveType where relevant).",
												items: {
													type: "object",
													properties: {
														date: { type: "string", format: "date-time" },
														status: { type: "string", description: "Present | Half-Day | Absent | Leave | Half-Leave | Weekly-Off | Holiday | Optional Holiday | WFH | OD | CO | CW" },
														shiftName: { type: "string", nullable: true },
														firstIn: { type: "string", nullable: true, description: "HH:MM" },
														lastOut: { type: "string", nullable: true, description: "HH:MM" },
														isLate: { type: "boolean" }, lateMinutes: { type: "integer" },
														isEarlyGoing: { type: "boolean" }, earlyMinutes: { type: "integer" },
														otHours: { type: "number" }, leaveType: { type: "string", nullable: true },
														hoursWorked: { type: "number" }
													}
												}
											}
										}
									},
									performance: {
										type: "object",
										description: "Monthly attendance KPIs + appraisal history. Present when `sections` includes `performance`.",
										properties: {
											month: { type: "integer" }, year: { type: "integer" },
											monthly: {
												type: "object", nullable: true,
												properties: {
													totalWorkingDays: { type: "number" }, presentDays: { type: "number" }, halfDays: { type: "number" },
													absentDays: { type: "number" }, leaveDays: { type: "number" }, lateDays: { type: "number" },
													earlyGoingDays: { type: "number" }, overtimeHours: { type: "number" },
													attendanceRate:  { type: "number", nullable: true, description: "presentDays / totalWorkingDays * 100" },
													punctualityRate: { type: "number", nullable: true, description: "(totalWorkingDays - lateDays) / totalWorkingDays * 100" }
												}
											},
											appraisals: {
												type: "array",
												items: {
													type: "object",
													properties: {
														cycle: { type: "object", nullable: true, description: "Populated AppraisalCycle { _id, name, periodType, periodStart, periodEnd, effectiveFrom, status }" },
														status: { type: "string" },
														selfRatingScore: { type: "number", nullable: true },
														managerRatingScore: { type: "number", nullable: true },
														finalRatingScore: { type: "number", nullable: true },
														finalGrade: { type: "string" },
														recommendation: { type: "string" },
														createdAt: { type: "string", format: "date-time" }
													}
												}
											},
											latestAppraisal: { type: "object", nullable: true, description: "Most recent appraisal, or null" }
										}
									}
								}
							}
						},
						meta: {
							type: "object",
							properties: {
								month: { type: "integer" }, year: { type: "integer" },
								sections: { type: "array", items: { type: "string" } },
								requestedCount: { type: "integer" }, returnedCount: { type: "integer" },
								unauthorizedIDs: { type: "array", items: { type: "string" }, description: "Requested ids outside the manager's scope (not queried)" },
								notFoundIDs:     { type: "array", items: { type: "string" }, description: "In-scope ids that no longer resolve to an employee" }
							}
						}
					}
				},
				Notice: {
					type: "object",
					description: "Notice / Announcement",
					properties: {
						_id:            { type: "string" },
						title:          { type: "string" },
						content:        { type: "string" },
						audience:       { type: "string", enum: ["Organization", "Department-Specific", "Employee-Specific", "Team-Specific"] },
						organizationID: { type: "object", description: "Populated { _id, name }" },
						departments:    { type: "array", description: "Populated when audience = Department-Specific", items: { type: "object" } },
						employees:      { type: "array", description: "Populated when audience = Employee-Specific",  items: { type: "object" } },
						teams:          { type: "array", description: "Populated when audience = Team-Specific",      items: { type: "object" } },
						department:     { type: "object", description: "Legacy singular target (kept for back-compat with v1 notices)" },
						employee:       { type: "object", description: "Legacy singular target (kept for back-compat with v1 notices)" },
						createdby:      { type: "object", description: "Populated { _id, firstname, lastname }" },
						creatorModel:   { type: "string", enum: ["HumanResources", "Admin", "Employee"] },
						createdAt:      { type: "string", format: "date-time" },
						updatedAt:      { type: "string", format: "date-time" }
					}
				},
				LoginPayload: {
					type: "object",
					required: ["email", "password"],
					properties: {
						email: {
							type: "string",
							description: "Email address, Phone Number, or EMP Code",
							example: "asdsa@gmail.com"
						},
						password: {
							type: "string",
							format: "password",
							example: "yourpassword"
						},
						device: {
							type: "object",
							description: "Device info object (Required for Mobile, Optional for Web)",
							properties: {
								deviceId: { type: "string", example: "A1B2C3D4E5F6" },
								deviceModel: { type: "string", example: "iPhone 14 Pro" },
								deviceName: { type: "string", example: "John's iPhone" },
								osVersion: { type: "string", example: "iOS 17.2" }
							}
						}
					}
				},

				EmployeeLoginResponse: {
					type: "object",
					properties: {
						success: { type: "boolean", example: true },
						message: { type: "string", example: "Employee Login Successfull" },
						token: { type: "string", description: "JWT token" },
						employeeID: { type: "string", description: "MongoDB ObjectId of the logged-in employee", example: "64abc123def4567890ghij12" },
						organizationID: { type: "string", description: "MongoDB ObjectId of the employee organization", example: "64xyz789abc1234567klmn90" },
						location: {
							type: "object",
							properties: {
								lat: { type: "string", example: "28.4595" },
								lng: { type: "string", example: "77.0266" },
								address: { type: "string", example: "Gurugram, Haryana" }
							}
						},
						attendanceConfig: {
							type: "object",
							properties: {
								maxDistanceMeters: { type: "number", example: 500 },
								allowRemote: { type: "boolean", example: true }
							}
						},
						user: {
							type: "object",
							properties: {
								firstname: { type: "string", example: "John" },
								lastname: { type: "string", example: "Doe" },
								empCode: { type: "string", example: "EMP0001" },
								email: { type: "string", example: "john.doe@email.com" },
								contactNumber: { type: "string", example: "9876543210" },
								status: { type: "string", example: "Active" },
								role: { type: "string", example: "Employee" },
								device: {
									type: "object",
									properties: {
										deviceId: { type: "string", example: "A1B2C3D4E5F6" },
										model: { type: "string", example: "iPhone 14 Pro" },
										name: { type: "string", example: "John's iPhone" },
										osVersion: { type: "string", example: "iOS 17.2" }
									}
								}
							}
						}
					}
				},
				CheckInPayload: {
					type: "object",
					properties: {
						location: { type: "string", example: "28.479162, 77.090830 (JMD Empire Square, 201-202, Mehrauli-Gurgaon Road, A Block, DLF Phase 1, Sector 28, Sarhol)", description: "Composite string with coords and address" },
						latitude: { type: "number", example: 28.4791622 },
						longitude: { type: "number", example: 77.09083 },
						locationName: { type: "string", example: "JMD Empire Square, 201-202, Mehrauli-Gurgaon Road, A Block, DLF Phase 1, Sector 28, Sarhol" },

						device: { type: "string", example: "LAVA LZX414" },
						date: { type: "string", format: "date-time" },
						time: { type: "string", example: "09:00" },
						remark: { type: "string" }
					}
				},
				ForgotPasswordPayload: {
					type: "object",
					required: ["email"],
					properties: {
						email: { type: "string", example: "employee@example.com" }
					}
				},
				VerifyOTPPayload: {
					type: "object",
					required: ["email", "otp"],
					properties: {
						email: { type: "string", example: "employee@example.com" },
						otp: { type: "string", example: "123456" }
					}
				},
				ResetPasswordPayload: {
					type: "object",
					required: ["password"],
					properties: {
						password: { type: "string", example: "newSecurePassword123" }
					}
				},
				AdminCheckActionPayload: {
					type: "object",
					required: ["employeeID"],
					properties: {
						employeeID: { type: "string" },
						location: { type: "string", example: "28.479162, 77.090830 (JMD Empire Square, 201-202, Mehrauli-Gurgaon Road, A Block, DLF Phase 1, Sector 28, Sarhol)", description: "Composite string with coords and address" },
						latitude: { type: "number", example: 28.4791622 },
						longitude: { type: "number", example: 77.09083 },
						locationName: { type: "string", example: "JMD Empire Square, 201-202, Mehrauli-Gurgaon Road, A Block, DLF Phase 1, Sector 28, Sarhol" },

						device: { type: "string", example: "Admin Panel" },
						date: { type: "string", format: "date-time" },
						time: { type: "string", example: "09:00" },
						remark: { type: "string" }
					}
				},
				CreateLeavePayload: {
					type: "object",
					required: ["title", "reason", "startdate", "enddate", "leaveType"],
					properties: {
						title: { type: "string" },
						reason: { type: "string" },
						startdate: { type: "string", format: "date" },
						enddate: { type: "string", format: "date" },
						leaveType: { type: "string", description: "Leave Type ID" },
						durationType: {
							type: "string",
							enum: ["Single Day", "Half Day", "Multiple Days"],
							default: "Single Day"
						},
						halfDaySession: {
							type: "string",
							enum: ["First Half", "Second Half"],
							description: "Required if durationType is Half Day"
						},
						isHalfDay: { type: "boolean", default: false, description: "Deprecated/derived from durationType" }
					}
				},
				CreateRequestPayload: {
					type: "object",
					required: ["requesttitle", "requestconent"],
					properties: {
						requesttitle: { type: "string" },
						requestconent: { type: "string" }
					}
				},
				CreateDesignationPayload: {
					type: "object",
					required: ["name", "description", "department"],
					properties: {
						name: { type: "string" },
						description: { type: "string" },
						department: { type: "string", description: "Department ID" }
					}
				},
				CreateDepartmentPayload: {
					type: "object",
					required: ["name", "description"],
					properties: {
						name: { type: "string" },
						description: { type: "string" }
					}
				},
				CreateEmployeePayload: {
					type: "object",
					required: ["firstname", "lastname", "email", "password", "designation", "department", "empCode"],
					properties: {
						firstname: { type: "string" },
						lastname: { type: "string" },
						email: { type: "string" },
						password: { type: "string" },
						contactnumber: { type: "string" },
						dob: { type: "string", format: "date" },
						gender: { type: "string", enum: ["Male", "Female", "Other"] },
						address: { type: "string" },
						designation: { type: "string", description: "Designation ID" },
						department: { type: "string", description: "Department ID" },
						empCode: { type: "string" },
						dateOfJoining: { type: "string", format: "date" },
						role: { type: "string", enum: ["Employee", "HR", "Admin"] },
						salary: { type: "number" }
					}
				},
				CreateShiftPayload: {
					type: "object",
					required: ["shiftName", "shiftCode", "startTime", "endTime"],
					properties: {
						shiftName: { type: "string" },
						shiftCode: { type: "string" },
						startTime: { type: "string", example: "09:00" },
						endTime: { type: "string", example: "18:00" },
						graceMinutes: { type: "integer", default: 0 },
						workingHours: { type: "number", default: 9 },
						daysOfWeek: { type: "array", items: { type: "integer" }, description: "0=Sun, 6=Sat" },
						color: { type: "string", example: "#FF0000" },
						description: { type: "string" }
					}
				},
				AssignShiftPayload: {
					type: "object",
					required: ["employeeID", "shiftID", "effectiveFrom"],
					properties: {
						employeeID: { type: "string" },
						shiftID: { type: "string" },
						effectiveFrom: { type: "string", format: "date" },
						effectiveTo: { type: "string", format: "date" },
						assignmentType: { type: "string", enum: ["Permanent", "Temporary", "Rotating"] }
					}
				},
				CalculateSalaryPayload: {
					type: "object",
					required: ["employeeID", "month", "year"],
					properties: {
						employeeID: { type: "string" },
						month: { type: "integer", minimum: 1, maximum: 12 },
						year: { type: "integer" }
					}
				},
				BulkCalculateSalaryPayload: {
					type: "object",
					required: ["month", "year"],
					properties: {
						month: { type: "integer", minimum: 1, maximum: 12 },
						year: { type: "integer" },
						organizationID: { type: "string" }
					}
				},
				CreateLoanPayload: {
					type: "object",
					required: ["employeeID", "loanAmount", "tenureMonths", "startDate"],
					properties: {
						employeeID: { type: "string" },
						loanAmount: { type: "number" },
						tenureMonths: { type: "integer" },
						startDate: {
							type: "object",
							properties: {
								month: { type: "integer", example: 1 },
								year: { type: "integer", example: 2026 }
							}
						},
						recoveryStart: {
							type: "object",
							properties: {
								month: { type: "integer", example: 1 },
								year: { type: "integer", example: 2026 }
							}
						},
						paidInstallments: { type: "integer", default: 0 },
						loanType: { type: "string", example: "Loan" },
						description: { type: "string" }
					}
				},
				ApplyLoanPayload: {
					type: "object",
					required: ["loanAmount", "tenureMonths", "startDate"],
					properties: {
						loanAmount: { type: "number" },
						tenureMonths: { type: "integer" },
						startDate: {
							type: "object",
							properties: {
								month: { type: "integer", example: 1 },
								year: { type: "integer", example: 2026 }
							}
						},
						loanType: { type: "string", example: "Loan" },
						description: { type: "string" }
					}
				},
				MarkEMIPaidPayload: {
					type: "object",
					required: ["month", "year"],
					properties: {
						month: { type: "integer", minimum: 1, maximum: 12 },
						year: { type: "integer" },
						remarks: { type: "string" }
					}
				},
				RejectLoanPayload: {
					type: "object",
					required: ["rejectionReason"],
					properties: {
						rejectionReason: { type: "string", example: "Ineligible for requested amount" }
					}
				},
				SkipEMIPayload: {
					type: "object",
					required: ["month", "year"],
					properties: {
						month: { type: "integer", minimum: 1, maximum: 12 },
						year: { type: "integer" },
						remarks: { type: "string" }
					}
				},
				ApproveLoanPayload: {
					type: "object",
					description: "Optional fields to modify loan during approval (HR/Admin only)",
					properties: {
						approvedAmount: { type: "number", description: "Override loan amount on approval" },
						tenureMonths: { type: "integer", description: "Override tenure if amount is changed" },
						startDate: {
							type: "object",
							properties: {
								month: { type: "integer", example: 4 },
								year: { type: "integer", example: 2026 }
							}
						},
						recoveryStart: {
							type: "object",
							properties: {
								month: { type: "integer", example: 4 },
								year: { type: "integer", example: 2026 }
							}
						}
					}
				},
				UpdateLoanPayload: {
					type: "object",
					description: "Update editable fields of a loan. Recalculates EMI and schedule.",
					properties: {
						loanAmount: { type: "number" },
						tenureMonths: { type: "integer" },
						startDate: {
							type: "object",
							properties: {
								month: { type: "integer", example: 1 },
								year: { type: "integer", example: 2026 }
							}
						},
						description: { type: "string" },
						paidInstallments: { type: "integer", description: "Number of installments already paid (backdated loans)" }
					}
				},
				PartialEMIPayload: {
					type: "object",
					required: ["month", "year", "partialAmount", "mode"],
					description: "Apply a partial EMI for a specific month. The deficit is deferred per the chosen mode.",
					properties: {
						month: { type: "integer", minimum: 1, maximum: 12 },
						year: { type: "integer", example: 2026 },
						partialAmount: { type: "number", description: "Amount to deduct this month (must be less than scheduled EMI)" },
						mode: {
							type: "string",
							enum: ["next_month", "selected_month", "spread_equally"],
							description: "How to recover the deficit: add to next month, a specific future month, or spread equally"
						},
						recoveryMonth: { type: "integer", minimum: 1, maximum: 12, description: "Required when mode is selected_month" },
						recoveryYear: { type: "integer", description: "Required when mode is selected_month" },
						remarks: { type: "string" }
					}
				},
				ExtraRecoveryPayload: {
					type: "object",
					required: ["month", "year", "extraAmount", "mode"],
					description: "Deduct extra amount in a particular month on top of the scheduled EMI.",
					properties: {
						month: { type: "integer", minimum: 1, maximum: 12 },
						year: { type: "integer", example: 2026 },
						extraAmount: { type: "number", description: "Extra amount to recover this month (on top of EMI)" },
						mode: {
							type: "string",
							enum: ["reduce_tenure", "reduce_emi", "credit_next_month"],
							description: "reduce_tenure: same EMI, fewer months. reduce_emi: same months, lower EMI. credit_next_month: offset next EMI(s)."
						},
						remarks: { type: "string" }
					}
				},
				DisburseLoanPayload: {
					type: "object",
					description: "Mark an approved loan as physically disbursed.",
					properties: {
						disbursedAmount: { type: "number", description: "Defaults to loanAmount if not provided" },
						disbursementDate: { type: "string", format: "date-time", description: "Defaults to current timestamp" },
						remarks: { type: "string" }
					}
				},
				LoanResponse: {
					type: "object",
					properties: {
						_id: { type: "string" },
						employee: {
							type: "object",
							properties: {
								_id: { type: "string" },
								firstname: { type: "string" },
								lastname: { type: "string" },
								empCode: { type: "string" }
							}
						},
						organizationID: { type: "string" },
						applicationDate: { type: "string", format: "date-time" },
						requestendAmount: { type: "number" },
						approvedAmount: { type: "number" },
						approvalDate: { type: "string", format: "date-time" },
						disbursedAmount: { type: "number" },
						disbursementDate: { type: "string", format: "date-time" },
						loanAmount: { type: "number" },
						loanType: { type: "string", enum: ["Loan", "Salary Advance", "Short-term Advance"] },
						isPaused: { type: "boolean" },
						tenureMonths: { type: "integer" },
						emiAmount: { type: "number" },
						paidAmount: { type: "number" },
						paidInstallments: { type: "integer" },
						remainingBalance: { type: "number" },
						startDate: { type: "object", properties: { month: { type: "integer" }, year: { type: "integer" } } },
						recoveryStart: { type: "object", properties: { month: { type: "integer" }, year: { type: "integer" } } },
						status: { type: "string", enum: ["Pending", "Under Review", "Approved", "Disbursed", "Rejected", "Completed"] },
						applicationSource: { type: "string", enum: ["HR", "Admin", "Employee", "Manager"] },
						rejectionReason: { type: "string" },
						description: { type: "string" },
						createdBy: {
							type: "object",
							properties: {
								id: { type: "string" },
								name: { type: "string" },
								role: { type: "string" }
							}
						},
						approvedBy: {
							type: "object",
							properties: {
								id: { type: "string" },
								name: { type: "string" },
								role: { type: "string" }
							}
						},
						repaymentSchedule: {
							type: "array",
							items: {
								type: "object",
								properties: {
									month: { type: "integer" },
									year: { type: "integer" },
									openingBalance: { type: "number" },
									emiAmount: { type: "number" },
									interestAmount: { type: "number" },
									closingBalance: { type: "number" },
									status: { type: "string", enum: ["Scheduled", "Paid", "Skipped"] },
									extraRecovery: { type: "number" },
									extraRecoveryMode: { type: "string", enum: ["reduce_tenure", "reduce_emi", "credit_next_month"] },
									totalDeducted: { type: "number" },
									deferredAmount: { type: "number" },
									deferralMode: { type: "string", enum: ["next_month", "selected_month", "spread_equally"] },
									remarks: { type: "string" }
								}
							}
						},
						modificationLog: {
							type: "array",
							items: {
								type: "object",
								properties: {
									action: { type: "string" },
									changedBy: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, role: { type: "string" } } },
									timestamp: { type: "string", format: "date-time" },
									changes: { type: "array", items: { type: "object", properties: { field: { type: "string" }, oldValue: {}, newValue: {} } } },
									remarks: { type: "string" }
								}
							}
						},
						createdAt: { type: "string", format: "date-time" },
						updatedAt: { type: "string", format: "date-time" }
					}
				},
				CompOffRequest: {
					type: "object",
					properties: {
						_id: { type: "string" },
						employee: { type: "string", description: "Employee ID" },
						workedDate: { type: "string", format: "date" },
						dayType: { type: "string", enum: ["Weekly-Off", "Holiday"] },
						compOffDays: { type: "number", example: 1.0 },
						status: { type: "string", enum: ["Pending", "Approved", "Rejected"] },
						approvedBy: { type: "string" },
						approvedByName: { type: "string" },
						remark: { type: "string" },
						organizationID: { type: "string" },
						createdAt: { type: "string", format: "date-time" }
					}
				},
				SidebarConfig: {
					type: "object",
					properties: {
						role: { type: "string", enum: ["HR", "Employee", "Manager"] },
						defaultPage: { type: "string" },
						defaultSidebarMode: { type: "string", enum: ["expanded", "collapsed"] },
						groups: {
							type: "array",
							items: {
								type: "object",
								properties: {
									key: { type: "string" },
									label: { type: "string" },
									visible: { type: "boolean" },
									order: { type: "integer" },
									items: {
										type: "array",
										items: {
											type: "object",
											properties: {
												key: { type: "string" },
												label: { type: "string" },
												visible: { type: "boolean" },
												pinned: { type: "boolean" },
												order: { type: "integer" }
											}
										}
									}
								}
							}
						},
						customLinks: {
							type: "array",
							items: {
								type: "object",
								properties: {
									label: { type: "string" },
									url: { type: "string" },
									icon: { type: "string" }
								}
							}
						}
					}
				},
				Shift: {
					type: "object",
					required: ["shiftName", "shiftCode", "startTime", "endTime"],
					properties: {
						_id: { type: "string" },
						shiftName: { type: "string" },
						shiftCode: { type: "string" },
						startTime: { type: "string", example: "09:00" },
						endTime: { type: "string", example: "18:00" },
						breakDuration: { type: "number", description: "In minutes" },
						workingHours: { type: "number" },
						daysOfWeek: {
							type: "array",
							items: { type: "integer", minimum: 0, maximum: 6 },
							description: "0 (Sunday) to 6 (Saturday)"
						},
						graceMinutes: { type: "number", default: 15 },
						color: { type: "string", example: "#4CAF50" },
						isActive: { type: "boolean", default: true },
						isNightShift: { type: "boolean" }
					}
				},
				WorkingHoursPayload: {
					type: "object",
					required: ["organizationID", "standardWorkingHours"],
					description: "Payload for creating or updating a Working Hours configuration",
					properties: {
						organizationID: { type: "string", description: "Organization this config belongs to" },
						standardWorkingHours: { type: "number", default: 9, minimum: 1, maximum: 24, description: "Expected working hours per day. Used as stdHours for threshold calculation only when no shift is assigned." },
						workingDaysPerWeek: { type: "integer", default: 5, minimum: 1, maximum: 7 },
						weeklyOffs: {
							type: "array",
							items: {
								type: "object",
								required: ["day"],
								properties: {
									day: { type: "string", enum: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] },
									frequency: { type: "string", default: "All", description: "All | 1st | 2nd | 3rd | 4th | Last (comma-separated for multiple)" }
								}
							}
						},
						graceMinutes: { type: "integer", default: 15, minimum: 0, maximum: 60, description: "Check-in grace: minutes after shift start before an arrival is marked Late" },
						checkOutGraceMinutes: { type: "integer", default: 0, minimum: 0, maximum: 60, description: "Check-out grace: added to raw hours-worked before threshold comparison (capped at stdHours)" },
						thresholdPresentPct: { type: "number", default: 85, minimum: 0, maximum: 100, description: "% of stdHours (or shift duration) required to be marked Present" },
						thresholdHalfDayPct: { type: "number", default: 50, minimum: 0, maximum: 100, description: "% of stdHours (or shift duration) required to be marked Half Day; below this = Absent" },
						overtimeEnabled: { type: "boolean", default: false },
						overtimeMultiplier: { type: "number", default: 1.5, minimum: 1 },
						overtimeGraceMinutes: { type: "integer", default: 0, minimum: 0, description: "Minimum extra minutes beyond shift end required to qualify for OT pay" },
						overtimeCalculationBaseType: { type: "string", enum: ["Basic Pay", "Full Pay", "Custom"], default: "Basic Pay" },
						overtimeCalculationCustomSets: { type: "array", items: { type: "string" }, description: "SalarySet IDs (only used when overtimeCalculationBaseType is Custom)" },
						weeklyOffWorkPolicy: { type: "string", enum: ["Pay", "Comp-Off", "None"], default: "None" },
						holidayWorkPolicy: { type: "string", enum: ["Pay", "Comp-Off", "None"], default: "None" },
						weeklyOffWorkMultiplier: { type: "number", default: 1.0 },
						holidayWorkMultiplier: { type: "number", default: 1.0 },
						compOffApprovalMode: { type: "string", enum: ["Auto", "Approval"], default: "Auto", description: "Auto: balance credited immediately on salary calc. Approval: manager must approve first." },
						compOffValidityDays: { type: "integer", default: 90, minimum: 1, description: "Days before an approved comp-off entry expires" },
						lateDaysAllowed: { type: "integer", default: 3, description: "Number of late arrivals allowed before penalty kicks in" },
						latePenaltyType: { type: "string", enum: ["Half-Day", "Full-Day", "None"], default: "None" },
						latePenaltyDeductionDays: { type: "number", default: 0.5, description: "Fraction of a day to deduct per penalty occurrence" },
						latePenaltyFrequency: { type: "integer", default: 3, description: "Penalty applied every X late days after the allowed limit" },
						sandwichRuleEnabled: { type: "boolean", default: false, description: "If true, week-offs/holidays between two absent days are also counted as absent" },
						lwpDeductionBaseType: { type: "string", enum: ["Basic Pay", "Full Pay", "Custom"], default: "Full Pay" },
						lwpDeductionCustomSets: { type: "array", items: { type: "string" }, description: "SalarySet IDs (only used when lwpDeductionBaseType is Custom)" },
						leavePriorityOrder: { type: "array", items: { type: "string" }, default: ["CL", "SL", "EL"], description: "Leave types tried in order before absent days become LOP" },
						attendanceApprovalEnabled: { type: "boolean", default: false },
						attendanceApprovalType: { type: "string", enum: ["Anyone", "Manager-Only"], default: "Anyone" },
						isActive: { type: "boolean", default: true }
					}
				},
				WorkingHoursConfig: {
					allOf: [
						{ $ref: "#/components/schemas/WorkingHoursPayload" },
						{
							type: "object",
							properties: {
								_id: { type: "string" },
								createdAt: { type: "string", format: "date-time" },
								updatedAt: { type: "string", format: "date-time" }
							}
						}
					]
				},
				ShiftAssignment: {
					type: "object",
					required: ["employeeID", "shiftID", "effectiveFrom"],
					properties: {
						employeeID: { type: "string" },
						shiftID: { type: "string" },
						assignmentType: { type: "string", enum: ["Permanent", "Temporary", "Rotating"] },
						effectiveFrom: { type: "string", format: "date" },
						effectiveTo: { type: "string", format: "date" },
						isActive: { type: "boolean" },
						notes: { type: "string" }
					}
				},
				DetailedEmployee: {
					type: "object",
					properties: {
						_id: { type: "string" },
						firstname: { type: "string" },
						lastname: { type: "string" },
						email: { type: "string" },
						contactnumber: { type: "string" },
						profilePhoto: { type: "string", description: "Profile picture — an <img>-loadable signed media URL (e.g. `/api/v1/media?ref=…&sig=…`) on read; stored internally as a blob ref. Upload via `POST /api/v1/employee/photo` (multipart, no base64)." },
						dob: { type: "string", format: "date" },
						role: { type: "string" },
						empCode: { type: "string" },
						joiningDate: { type: "string", format: "date-time" },
						gender: { type: "string" },
						maritalStatus: { type: "string" },
						bankAccountNumber: { type: "string" },
						bankName: { type: "string" },
						bankBranch: { type: "string" },
						ifscCode: { type: "string" },
						accountType: { type: "string", enum: ["", "Savings", "Current"] },
						paymentMode: { type: "string", enum: ["Bank", "Cash", "Cheque", "UPI"] },
						panNumber: { type: "string" },
						uanNumber: { type: "string" },
						epfNumber: { type: "string" },
						esiNumber: { type: "string" },
						aadharNumber: { type: "string" },
						biometricId: { type: "string" },
						taxRegimePreference: { type: "string", enum: ["", "New", "Old"] },
						pfOptOut: { type: "boolean" },
						esiManualExempt: { type: "boolean" },
						tdsManualExempt: { type: "boolean" },
						// ── Extended greytHR/Keka profile fields ──────────────────────────────
						salutation: { type: "string", description: "Mr / Ms / Mrs / Dr / Prof" },
						middleName: { type: "string" },
						displayName: { type: "string", description: "Preferred / known-as name" },
						personalEmail: { type: "string", format: "email" },
						alternateContactNumber: { type: "string" },
						dateOfBirth: { type: "string", format: "date" },
						placeOfBirth: { type: "string" },
						bloodGroup: { type: "string", enum: ["", "A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"] },
						nationality: { type: "string", example: "Indian" },
						religion: { type: "string" },
						casteCategory: { type: "string", enum: ["", "General", "OBC", "SC", "ST", "EWS", "Other"] },
						fatherName: { type: "string" },
						motherName: { type: "string" },
						spouseName: { type: "string" },
						marriageDate: { type: "string", format: "date", nullable: true },
						emergencyContactName: { type: "string" },
						emergencyContactPhone: { type: "string" },
						emergencyContactRelation: { type: "string" },
						currentAddress: { type: "object", properties: { street: { type: "string" }, city: { type: "string" }, state: { type: "string" }, pincode: { type: "string" }, country: { type: "string" } } },
						permanentAddress: { type: "object", properties: { street: { type: "string" }, city: { type: "string" }, state: { type: "string" }, pincode: { type: "string" }, country: { type: "string" } } },
						// Identity (extras)
						passportNumber: { type: "string" },
						passportExpiry: { type: "string", format: "date", nullable: true },
						drivingLicenseNumber: { type: "string" },
						voterIDNumber: { type: "string" },
						nameAsPerAadhaar: { type: "string" },
						nameAsPerPAN: { type: "string" },
						// Education
						highestQualification: { type: "string" },
						university: { type: "string" },
						yearOfPassing: { type: "integer", nullable: true },
						// Diversity & compliance
						physicallyChallenged: { type: "boolean" },
						disabilityType: { type: "string" },
						disabilityPercentage: { type: "number", nullable: true },
						internationalWorker: { type: "boolean", description: "PF Para-83 relevance for foreign nationals" },
						covidVaccination: {
							type: "object",
							properties: {
								vaccinated: { type: "boolean" },
								vaccineName: { type: "string" },
								doses: { type: "integer" },
								firstDoseDate: { type: "string", format: "date", nullable: true },
								secondDoseDate: { type: "string", format: "date", nullable: true },
								boosterDate: { type: "string", format: "date", nullable: true }
							}
						},
						// Employment (extras)
						workLocation: { type: "string" },
						costCenter: { type: "string" },
						businessUnit: { type: "string" },
						noticePeriodDays: { type: "integer" },
						probationPeriodDays: { type: "integer" },
						previousEmployment: {
							type: "array",
							items: { type: "object", properties: { companyName: { type: "string" }, designation: { type: "string" }, fromDate: { type: "string", format: "date" }, toDate: { type: "string", format: "date" }, lastDrawnSalary: { type: "number" } } }
						},
						dependents: {
							type: "array",
							description: "Family / PF-gratuity-insurance nominees",
							items: { type: "object", properties: { name: { type: "string" }, relationship: { type: "string" }, dateOfBirth: { type: "string", format: "date", nullable: true }, gender: { type: "string" }, aadhaarNumber: { type: "string" }, isNominee: { type: "boolean" }, nominationPercentage: { type: "number" }, isDependent: { type: "boolean" } } }
						},
						status: { type: "string", enum: ["Active", "Inactive", "Suspend", "Block"] },
						designation: {
							type: "object",
							properties: {
								_id: { type: "string" },
								name: { type: "string" }
							}
						},
						organizationID: {
							type: "object",
							properties: {
								_id: { type: "string" },
								name: { type: "string" }
							}
						},
						reportingManagerIDs: {
							type: "array",
							items: {
								type: "object",
								properties: {
									_id: { type: "string" },
									firstname: { type: "string" },
									lastname: { type: "string" },
									empCode: { type: "string" }
								}
							}
						},
						currentShiftID: {
							type: "object",
							properties: {
								_id: { type: "string" },
								shiftName: { type: "string" },
								startTime: { type: "string" },
								endTime: { type: "string" }
							}
						}
					}
				},
				EmployeeDocument: {
					type: "object",
					description: "An employee's KYC / statutory / education / experience document. The file is stored via the secure-upload stack (blob in prod) and served ONLY through the authenticated `/api/v1/secure-file` proxy — `fileUrl` is an internal reference, never a public URL.",
					properties: {
						_id: { type: "string" },
						employee: { type: "string", description: "Employee _id" },
						organizationID: { type: "string" },
						docType: { type: "string", enum: ["Aadhaar", "PAN", "Passport", "DrivingLicense", "VoterID", "BankProof", "PhotoID", "EducationalCertificate", "ExperienceLetter", "RelievingLetter", "PayslipPrev", "OfferLetter", "Form16Prev", "MedicalCertificate", "AddressProof", "Other"] },
						title: { type: "string", description: "Free-text label, e.g. \"B.Tech Degree — 2019\"" },
						fileUrl: { type: "string", description: "Internal stored reference — open via GET /api/v1/secure-file, not directly" },
						fileName: { type: "string" },
						contentType: { type: "string" },
						number: { type: "string", description: "e.g. Aadhaar / PAN / Passport number" },
						issueDate: { type: "string", format: "date", nullable: true },
						expiryDate: { type: "string", format: "date", nullable: true, description: "Meaningful for Passport / DrivingLicense / VoterID / MedicalCertificate; drives expiry alerts" },
						verified: { type: "boolean" },
						verifiedByName: { type: "string" },
						verifiedByRole: { type: "string" },
						verifiedAt: { type: "string", format: "date-time", nullable: true },
						uploadedByName: { type: "string" },
						uploadedByRole: { type: "string", description: "Employee | HR | Admin" },
						uploadedAt: { type: "string", format: "date-time" },
						notes: { type: "string" }
					}
				},
				DepartmentResponse: {
					type: "object",
					properties: {
						_id: { type: "string" },
						name: { type: "string" },
						description: { type: "string" },
						organizationID: {
							type: "object",
							properties: {
								_id: { type: "string" },
								name: { type: "string" }
							}
						},
						ot_enabled: { type: "boolean" },
						employees: {
							type: "array",
							items: { $ref: "#/components/schemas/DetailedEmployee" }
						}
					}
				},
				AttendanceRecord: {
					type: "object",
					properties: {
						_id: { type: "string" },
						employee: { $ref: "#/components/schemas/DetailedEmployee" },
						organizationID: { type: "object", properties: { _id: { type: "string" }, name: { type: "string" } } },
						date: { type: "string", format: "date" },
						logs: {
							type: "array",
							items: {
								type: "object",
								properties: {
									checkIn: { type: "string", format: "date-time" },
									checkOut: { type: "string", format: "date-time" },
									checkInLocation: { type: "string" },
									checkOutLocation: { type: "string" },
									checkInRemark: { type: "string" },
									checkOutRemark: { type: "string" }
								}
							}
						},
						totalWorkingHours: { type: "number" },
						status: { type: "string" }
					}
				},
				SalaryRecord: {
					type: "object",
					properties: {
						_id: { type: "string" },
						employee: { type: "object", properties: { firstname: { type: "string" }, lastname: { type: "string" }, empCode: { type: "string" } } },
						organizationID: { type: "object", properties: { name: { type: "string" } } },
						month: { type: "integer" },
						year: { type: "integer" },
						totalSalary: { type: "number" },
						status: { type: "string" },
						salarySets: {
							type: "array",
							items: {
								type: "object",
								properties: {
									set: { type: "object", properties: { name: { type: "string" }, type: { type: "string" } } },
									amount: { type: "number" }
								}
							}
						}
					}
				},
				RequestRecord: {
					type: "object",
					properties: {
						_id: { type: "string" },
						employee: { $ref: "#/components/schemas/DetailedEmployee" },
						requesttitle: { type: "string" },
						requestconent: { type: "string" },
						status: { type: "string", enum: ["Pending", "Approved", "Rejected"] },
						createdAt: { type: "string", format: "date-time" }
					}
				},
				LeaveRecord: {
					type: "object",
					properties: {
						_id: { type: "string" },
						employee: { $ref: "#/components/schemas/DetailedEmployee" },
						leaveType: { type: "object", properties: { name: { type: "string" } } },
						startdate: { type: "string", format: "date" },
						enddate: { type: "string", format: "date" },
						status: { type: "string", enum: ["Pending", "Approved", "Rejected"] },
						reason: { type: "string" },
						durationType: { type: "string" }
					}
				},
				AppraisalTemplate: {
					type: "object",
					properties: {
						_id: { type: "string" },
						name: { type: "string", example: "Engineering Q3 Review" },
						description: { type: "string" },
						sections: {
							type: "array",
							items: {
								type: "object",
								properties: {
									title: { type: "string" },
									questions: {
										type: "array",
										items: {
											type: "object",
											properties: {
												question: { type: "string" },
												type: { type: "string", enum: ["rating", "text"] },
												weight: { type: "number" }
											}
										}
									}
								}
							}
						}
					}
				},
				AppraisalCycle: {
					type: "object",
					properties: {
						_id: { type: "string" },
						name: { type: "string", example: "Annual Review 2025" },
						startDate: { type: "string", format: "date" },
						endDate: { type: "string", format: "date" },
						status: { type: "string", enum: ["Draft", "Active", "Closed"] },
						template: { type: "string", description: "Template ID" }
					}
				},
				Appraisal: {
					type: "object",
					properties: {
						_id: { type: "string" },
						employee: { type: "string", description: "Employee ID" },
						cycle: { type: "string", description: "Cycle ID" },
						selfAssessment: {
							type: "object",
							properties: {
								ratings: { type: "object" },
								comments: { type: "string" },
								submittedAt: { type: "string", format: "date-time" }
							}
						},
						managerReview: {
							type: "object",
							properties: {
								ratings: { type: "object" },
								comments: { type: "string" },
								submittedAt: { type: "string", format: "date-time" }
							}
						},
						finalScore: { type: "number" },
						status: { type: "string", enum: ["Pending-Self", "Pending-Manager", "Pending-HR", "Approved", "Rejected"] }
					}
				},
				OrganizationType: {
					type: "object",
					properties: {
						_id: { type: "string" },
						name: { type: "string", example: "Standalone" },
						description: { type: "string" },
						slug: { type: "string" },
						createdAt: { type: "string", format: "date-time" },
						updatedAt: { type: "string", format: "date-time" }
					}
				},
				RegularizationRequest: {
					type: "object",
					properties: {
						_id: { type: "string" },
						employeeID: { type: "string", description: "Employee ID" },
						organizationID: { type: "string", description: "Organization ID" },
						date: { type: "string", format: "date" },
						monthYear: { type: "string", example: "2026-03" },
						reason: { type: "string" },
						requestType: { type: "string", enum: ["Missing Check-in", "Missing Check-out", "Wrong Time", "Full Day Correction"] },
						requestedCheckIn: { type: "string", example: "09:00" },
						requestedCheckOut: { type: "string", example: "18:00" },
						requestedStatus: { type: "string", enum: ["Present", "Half Day", "WFH", "OD"] },
						status: { type: "string", enum: ["Pending", "Approved", "Rejected"] },
						approvedBy: { type: "string" },
						approvedByType: { type: "string", enum: ["Admin", "HumanResources", "Employee"] },
						approvedByName: { type: "string" },
						remark: { type: "string" },
						createdAt: { type: "string", format: "date-time" },
						updatedAt: { type: "string", format: "date-time" }
					}
				},
				ProfileUpdateRequest: {
					type: "object",
					properties: {
						_id: { type: "string" },
						employeeID: { type: "string", description: "Employee ObjectId (populated with firstname, lastname, empCode, email)" },
						organizationID: { type: "string", description: "Organization ObjectId" },
						changes: {
							type: "object",
							description: "Map of field changes. Each key is a field name, value has oldValue and newValue",
							additionalProperties: {
								type: "object",
								properties: {
									oldValue: { description: "Previous value (any type)" },
									newValue: { description: "Requested new value (any type)" }
								}
							},
							example: {
								firstname: { oldValue: "John", newValue: "Jonathan" },
								contactnumber: { oldValue: "9876543210", newValue: "9123456789" }
							}
						},
						reason: { type: "string", description: "Employee's reason for the change", example: "Updated phone number" },
						status: { type: "string", enum: ["Pending", "Approved", "Rejected"], default: "Pending" },
						approvalTarget: { type: "string", enum: ["Manager", "HR"], description: "Who the request is routed to" },
						assignedApproverID: { type: "string", description: "ObjectId of the assigned approver" },
						assignedApproverType: { type: "string", enum: ["Employee", "HumanResources", "Admin"] },
						approvedBy: { type: "string", description: "ObjectId of who actioned the request" },
						approvedByType: { type: "string", enum: ["Admin", "HumanResources", "Employee"] },
						remark: { type: "string", description: "Approver remark on approval/rejection" },
						createdAt: { type: "string", format: "date-time" },
						updatedAt: { type: "string", format: "date-time" }
					}
				},
				ShiftSwapRequest: {
					type: "object",
					properties: {
						_id: { type: "string" },
						requestedBy: { type: "string", description: "Employee ID" },
						swapWithEmployee: { type: "string", description: "Employee ID" },
						swapDate: { type: "string", format: "date" },
						requestedByShiftID: { type: "string", description: "Shift ID" },
						swapWithShiftID: { type: "string", description: "Shift ID" },
						organizationID: { type: "string", description: "Organization ID" },
						requesterReason: { type: "string" },
						peerStatus: { type: "string", enum: ["Pending", "Approved", "Rejected"] },
						peerRemark: { type: "string" },
						peerRespondedAt: { type: "string", format: "date-time" },
						status: { type: "string", enum: ["Pending", "PeerApproved", "Approved", "Rejected"] },
						approvedBy: { type: "string" },
						approvedByType: { type: "string", enum: ["Admin", "HumanResources"] },
						approverRemark: { type: "string" },
						approvedAt: { type: "string", format: "date-time" },
						createdAt: { type: "string", format: "date-time" },
						updatedAt: { type: "string", format: "date-time" }
					}
				},
				ClientLocation: {
					type: "object",
					properties: {
						_id: { type: "string" },
						name: { type: "string" },
						address: { type: "string" },
						location: { type: "object", properties: { lat: { type: "string" }, lng: { type: "string" } } },
						radiusMeters: { type: "number" },
						contactPerson: { type: "string" },
						contactNumber: { type: "string" },
						isActive: { type: "boolean" },
						radiusOverrideByDesignation: {
							type: "array",
							items: { type: "object", properties: { designationID: { type: "string" }, radiusMeters: { type: "number" } } }
						},
						radiusOverrideByDepartment: {
							type: "array",
							items: { type: "object", properties: { departmentID: { type: "string" }, radiusMeters: { type: "number" } } }
						},
						visitConfig: {
							type: "object",
							description: "Per-zone visit-tracker rules. Each *Required field is tri-state: 'disabled' hides the prompt, 'optional' shows it, 'mandatory' enforces it.",
							properties: {
								photoRequired:   { type: "string", enum: ["disabled", "optional", "mandatory"], default: "optional" },
								notesRequired:   { type: "string", enum: ["disabled", "optional", "mandatory"], default: "optional" },
								outcomeRequired: { type: "string", enum: ["disabled", "optional", "mandatory"], default: "optional" },
								minDurationMinutes: { type: "number", default: 0, description: "Visits shorter than this are auto-flagged for manager review. 0 = no minimum." },
								outcomeOptions: { type: "array", items: { type: "string" }, description: "Org-customizable outcome dropdown values (e.g. ['Successful','Follow-up','Customer absent']). Empty = free-text outcome field." }
							}
						}
					}
				},
				VisitSchedule: {
					type: "object",
					properties: {
						_id: { type: "string" },
						employeeID: { type: "string" },
						clientLocationID: { type: "string" },
						scheduledDate: { type: "string", format: "date-time" },
						status: { type: "string", enum: ["Scheduled", "Visit-Started", "Completed", "Missed", "Cancelled"] },
						priority: { type: "string", enum: ["High", "Medium", "Low"] },
						source: { type: "string", enum: ["Scheduled", "Self-Initiated"], description: "Scheduled = manager-assigned; Self-Initiated = employee New Report" },
						clients: { type: "array", description: "Multi-client list for self reports (zones and/or typed names). Empty for scheduled visits.", items: { type: "object", properties: { clientLocationID: { type: "string", nullable: true }, name: { type: "string" } } } },
						approverMode: { type: "string", enum: ["Manager", "HR", "SpecificHR"], description: "Frozen from org visitReportConfig at submit." },
						assignedApproverID: { type: "string", nullable: true, description: "Specific Employee this report is routed to." },
						visitNotes: { type: "string", description: "Remark/description (self report reuses this)." },
						assignedBy: { type: "string" },
						checkIn: {
							type: "object",
							description: "Populated when the employee taps 'Start Visit' (typically from a geofence-enter push). Photo/notes presence depends on the zone's visitConfig.",
							properties: {
								time: { type: "string", format: "date-time" },
								lat: { type: "number" },
								lng: { type: "number" },
								distanceFromZone: { type: "number", description: "Meters between check-in coords and zone center (Haversine)." },
								photoURL: { type: "string", description: "Signed media URL on READ. On WRITE send a base64 data URI — the server uploads it to Azure Blob, stores only a ref, and returns a short-lived signed /api/v1/media URL (default 7d TTL). Do not persist the returned URL." },
								notes: { type: "string" },
								device: { type: "string", description: "Read-only. Resolved server-side from the employee's own HR-approved registered device (Employee.device — see DeviceRequestsPage). Empty for a web-only session, since device registration is a mobile-only concept." }
							}
						},
						checkOut: {
							type: "object",
							description: "Populated when the employee taps 'End Visit'. Outcome is gated by visitConfig.outcomeRequired.",
							properties: {
								time: { type: "string", format: "date-time" },
								lat: { type: "number" },
								lng: { type: "number" },
								distanceFromZone: { type: "number" },
								photoURL: { type: "string" },
								notes: { type: "string" },
								outcome: { type: "string", description: "Free-text or one of clientLocation.visitConfig.outcomeOptions" },
								device: { type: "string", description: "Read-only. Resolved server-side from the employee's own HR-approved registered device. Empty for a web-only session." }
							}
						},
						durationMinutes: { type: "number", description: "checkOut.time − checkIn.time, in minutes." },
						autoFlagged: { type: "boolean", description: "True if check-in/check-out was out of zone OR duration < minDurationMinutes." },
						autoFlagReason: { type: "string", description: "Human-readable reason(s), semicolon-separated when multiple." },
						verificationStatus: {
							type: "string",
							enum: ["Auto-Verified", "Pending-Manual", "Verified", "Flagged", "Rejected"],
							default: "Pending-Manual",
							description: "Auto-Verified when no flags raised; Pending-Manual when flagged; Verified/Rejected after manager review."
						},
						verifiedBy: { type: "string", description: "Manager/HR/Admin ObjectId" },
						verifiedAt: { type: "string", format: "date-time" },
						verifierComment: { type: "string" }
					}
				},
				SalarySet: {
					type: "object",
					properties: {
						_id: { type: "string" },
						name: { type: "string" },
						type: { type: "string", enum: ["Earning", "Deduction"] },
						calcType: { type: "string", enum: ["Percentage", "Flat", "Formula"] },
						defaultValue: { type: "number" },
						isActive: { type: "boolean" },
						isSystemDefault: { type: "boolean" }
					}
				},
				LeaveType: {
					type: "object",
					properties: {
						_id: { type: "string" },
						name: { type: "string" },
						maxDays: { type: "number" },
						carryForward: { type: "boolean" },
						maxCarryForward: { type: "number", description: "0 = unlimited carry-forward" },
						carryForwardPeriod: { type: "string", example: "April-March", description: "Leave year period, e.g. April-March or January-December" },
						isPaid: { type: "boolean" },
						isActive: { type: "boolean" },
						isHalfDay: { type: "boolean" },
						leaveFor: { type: "string", enum: ["Male", "Female", "Other", "All"] },
						isSystemDefault: { type: "boolean" },
						isCompOff: { type: "boolean" },
						allocationMode: { type: "string", enum: ["lump-sum", "pro-rata", "accrual"], default: "lump-sum", description: "lump-sum = full grant on period start; pro-rata = proportional to remaining months (first year only); accrual = earned month-by-month" },
						accrualFrequency: { type: "string", enum: ["monthly", "quarterly"], default: "monthly", description: "How often leaves accrue (only relevant when allocationMode=accrual)" },
						encashmentEnabled: { type: "boolean", default: false, description: "Whether unused leaves of this type can be encashed" },
						maxEncashableDays: { type: "number", default: 0, description: "Max days that can be encashed per period; 0 = unlimited" }
					}
				},
				LeaveEncashment: {
					type: "object",
					properties: {
						_id: { type: "string" },
						employee: { type: "string", description: "Employee ObjectId" },
						leaveType: { type: "string", description: "LeaveType ObjectId" },
						daysEncashed: { type: "number" },
						perDaySalary: { type: "number", description: "Per-day salary from latest SalaryCalculation record" },
						totalAmount: { type: "number", description: "daysEncashed × perDaySalary" },
						encashedBy: { type: "string", description: "HR / Admin ObjectId who triggered the encashment" },
						encashedByType: { type: "string", enum: ["Admin", "HumanResources"] },
						reason: { type: "string", enum: ["Year-End", "Exit", "Manual"] },
						notes: { type: "string" },
						organizationID: { type: "string" },
						createdAt: { type: "string", format: "date-time" }
					}
				},
				GenerateRequest: {
					type: "object",
					properties: {
						_id: { type: "string" },
						requesttitle: { type: "string" },
						requestconent: { type: "string" },
						employee: { type: "string" },
						status: { type: "string", enum: ["Pending", "Approved", "Rejected"] }
					}
				},
				WorkingHours: {
					type: "object",
					properties: {
						_id: { type: "string" },
						organizationID: { type: "string" },
						standardWorkingHours: { type: "number" },
						workingDaysPerWeek: { type: "number" },
						isActive: { type: "boolean" }
					}
				},
				Organization: {
					type: "object",
					properties: {
						_id: { type: "string" },
						name: { type: "string" },
						description: { type: "string" },
						OrganizationURL: { type: "string" },
						OrganizationMail: { type: "string" },
						gstNo: { type: "string" },
						Address: { type: "string" },
						orgType: { type: "string", description: "OrganizationType ID" },
						parentOrganization: { type: "string", description: "Parent Organization ID" },
						location: {
							type: "object",
							properties: {
								lat: { type: "string" },
								lng: { type: "string" },
								address: { type: "string" }
							}
						},
						attendanceConfig: {
							type: "object",
							properties: {
								maxDistanceMeters: { type: "number" },
								allowRemote: { type: "boolean" }
							}
						},
						isActive: { type: "boolean" }
					}
				},
				CreateOrganizationPayload: {
					type: "object",
					required: ["name", "description", "OrganizationURL", "OrganizationMail"],
					properties: {
						name: { type: "string" },
						description: { type: "string" },
						OrganizationURL: { type: "string" },
						OrganizationMail: { type: "string" },
						gstNo: { type: "string" },
						Address: { type: "string" },
						orgType: { type: "string" },
						parentOrganizationID: { type: "string" },
						location: {
							type: "object",
							properties: {
								lat: { type: "string" },
								lng: { type: "string" },
								address: { type: "string" }
							}
						},
						attendanceConfig: {
							type: "object",
							properties: {
								maxDistanceMeters: { type: "number" },
								allowRemote: { type: "boolean" }
							}
						}
					}
				},
				HR: {
					type: "object",
					properties: {
						_id: { type: "string" },
						firstname: { type: "string" },
						lastname: { type: "string" },
						email: { type: "string" },
						contactNumber: { type: "string" },
						role: { type: "string", enum: ["HR-HR", "HR-Admin", "HR-Manager"] },
						organizationID: { type: "string" },
						status: { type: "string", enum: ["Active", "Inactive"] }
					}
				},
				CreateHRPayload: {
					type: "object",
					required: ["firstname", "lastname", "email", "password", "contactnumber", "organizationID"],
					properties: {
						firstname: { type: "string" },
						lastname: { type: "string" },
						email: { type: "string" },
						password: { type: "string" },
						contactnumber: { type: "string" },
						organizationID: { type: "string" },
						role: { type: "string", enum: ["HR", "HR-Admin"] },
						createEmployeeProfile: { type: "boolean" },
						joiningDate: { type: "string", format: "date" },
						department: { type: "string" },
						designation: { type: "string" }
					}
				},
				UpdateHRPayload: {
					type: "object",
					required: ["hrID"],
					properties: {
						hrID: { type: "string" },
						firstname: { type: "string" },
						lastname: { type: "string" },
						email: { type: "string" },
						contactnumber: { type: "string" },
						organizationID: { type: "string" },
						role: { type: "string" }
					}
				},
				TransferEmployeePayload: {
					type: "object",
					required: ["employeeID", "newOrganizationID"],
					properties: {
						employeeID: { type: "string" },
						newOrganizationID: { type: "string" },
						newDepartmentID: { type: "string" },
						newDesignationID: { type: "string" }
					}
				},
				ResetPasswordAdminPayload: {
					type: "object",
					required: ["hrID", "newPassword"],
					properties: {
						hrID: { type: "string" },
						employeeID: { type: "string" },
						newPassword: { type: "string" }
					}
				},
				UpdateTeamWeeklyOffsPayload: {
					type: "object",
					required: ["employeeID", "weeklyOffs"],
					properties: {
						employeeID: { type: "string" },
						weeklyOffs: { type: "array", items: { type: "string" }, example: ["Sunday"] }
					}
				},
				BulkUpdateWeeklyOffsPayload: {
					type: "object",
					required: ["employeeIDs", "weeklyOffs"],
					properties: {
						employeeIDs: { type: "array", items: { type: "string" } },
						weeklyOffs: { type: "array", items: { type: "string" }, example: ["Sunday"] }
					}
				},
				ManagerUpdateTeamMemberPayload: {
					type: "object",
					required: ["employeeID", "updatedEmployee"],
					properties: {
						employeeID: { type: "string" },
						updatedEmployee: {
							type: "object",
							properties: {
								firstname: { type: "string" },
								lastname: { type: "string" },
								email: { type: "string" },
								contactnumber: { type: "string" },
								department: { type: "string" },
								designation: { type: "string" },
								joiningDate: { type: "string", format: "date" },
								resignationDate: { type: "string", format: "date" },
								gender: { type: "string", enum: ["Male", "Female", "Other"] },
								maritalStatus: { type: "string", enum: ["Single", "Married", "Divorced", "Widowed"] },
								status: { type: "string", enum: ["Active", "Inactive", "On-Leave", "Terminated", "Resigned"] },
								role: { type: "string" },
								bankAccountNumber: { type: "string" },
								bankName: { type: "string" },
								panNumber: { type: "string" },
								uanNumber: { type: "string" },
								epfNumber: { type: "string" },
								esiNumber: { type: "string" },
								aadharNumber: { type: "string" }
							}
						}
					}
				},
				CreateSwapRequestPayload: {
					type: "object",
					required: ["swapWithEmployee", "swapDate"],
					properties: {
						swapWithEmployee: { type: "string", description: "Target employee ID" },
						swapDate: { type: "string", format: "date" },
						requesterReason: { type: "string" }
					}
				},
				// Corrected against controllers/ShiftSwapRequest.controller.js
				// HandlePeerRespondToSwap — was documenting `status`; the handler reads
				// `peerStatus` (a real accuracy bug found during the swagger-employee.js
				// duplicate-path audit, 2026-08-19).
				PeerRespondSwapPayload: {
					type: "object",
					required: ["peerStatus"],
					properties: {
						peerStatus: { type: "string", enum: ["Approved", "Rejected"] },
						peerRemark: { type: "string" }
					}
				},
				HRApproveSwapPayload: {
					type: "object",
					required: ["status"],
					properties: {
						status: { type: "string", enum: ["Approved", "Rejected"] },
						approverRemark: { type: "string" }
					}
				},
				// Corrected against controllers/ShiftSwapRequest.controller.js
				// HandleAdminCreateSwap — was documenting employee1/employee2/shift1/shift2,
				// none of which the handler reads (found during the same audit as above).
				AdminCreateSwapPayload: {
					type: "object",
					required: ["requestedBy", "swapWithEmployee", "swapDate"],
					properties: {
						requestedBy: { type: "string", description: "Employee A ObjectId" },
						swapWithEmployee: { type: "string", description: "Employee B ObjectId" },
						swapDate: { type: "string", format: "date" },
						requesterReason: { type: "string" }
					}
				},
				BulkSalarySetPayload: {
					type: "object",
					required: ["salarySets"],
					properties: {
						organizationID: { type: "string" },
						salarySets: {
							type: "array",
							items: {
								type: "object",
								required: ["name"],
								properties: {
									name: { type: "string" },
									type: { type: "string", enum: ["Earning", "Deduction"] },
									calcType: { type: "string", enum: ["Percentage", "Flat"] },
									defaultValue: { type: "number" }
								}
							}
						}
					}
				},
				BulkLeaveTypePayload: {
					type: "object",
					required: ["leaveTypes"],
					properties: {
						organizationID: { type: "string" },
						leaveTypes: {
							type: "array",
							items: {
								type: "object",
								required: ["leaveName"],
								properties: {
									leaveName: { type: "string" },
									maxDays: { type: "number" },
									carryForward: { type: "boolean" },
									isPaid: { type: "boolean" }
								}
							}
						}
					}
				},
				UpdateEmployeeLeaveBalancePayload: {
					type: "object",
					required: ["leaveTypeID", "newBalance"],
					properties: {
						leaveTypeID: { type: "string" },
						newBalance: { type: "number" }
					}
				}
			}
		},
		paths: {
			/* ================= TENANT — DEDICATED DB (Admin + public resolve) ================= */
			"/api/v1/tenant/resolve": {
				post: {
					tags: ["Tenant - Dedicated DB"],
					summary: "Resolve tenant marker (public)",
					description: "Frontend calls this at boot to learn its tenant code by host/companyCode. Unknown → shared default. Never exposes instance addresses.",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/TenantResolvePayload" } } } },
					responses: { 200: { description: "OK", content: { "application/json": { schema: { $ref: "#/components/schemas/TenantResolveResponse" } } } } }
				}
			},
			"/api/v1/tenant/resolve-by-identifier": {
				post: {
					tags: ["Tenant - Dedicated DB"],
					summary: "Home-realm discovery for single-domain login (public)",
					description: "Single-domain login step BEFORE sending credentials: send the typed identifier (email OR mobile) to learn which dedicated tenant to route to. Returns shared (pooled control plane), dedicated+tenantCode (set X-Tenant-Code header, then log in), or dedicated+needsCode (ask for a Company Code). Never reveals whether a password is valid.",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/TenantResolveByIdentifierPayload" } } } },
					responses: { 200: { description: "OK", content: { "application/json": { schema: { $ref: "#/components/schemas/TenantResolveByIdentifierResponse" } } } } }
				}
			},
			"/api/v1/tenant/provision": {
				post: {
					tags: ["Tenant - Dedicated DB"], security: [{ bearerAuth: [] }],
					summary: "Provision a dedicated-DB tenant (Admin)",
					description: "Creates a new database in the cluster, seeds the root org + owner HR, and brings up the per-tenant instance.",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/TenantProvisionPayload" } } } },
					responses: { 201: { description: "Provisioned" }, 403: { description: "Plan lacks Dedicated Database entitlement" }, 409: { description: "tenantCode/dbName/host already exists" } }
				}
			},
			"/api/v1/tenant/registry": {
				get: {
					tags: ["Tenant - Dedicated DB"], security: [{ bearerAuth: [] }],
					summary: "List dedicated tenants (Admin)",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/tenant/{tenantCode}/status": {
				patch: {
					tags: ["Tenant - Dedicated DB"], security: [{ bearerAuth: [] }],
					summary: "Suspend / resume / update instance address for a tenant (Admin)",
					parameters: [{ in: "path", name: "tenantCode", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/TenantStatusPayload" } } } },
					responses: { 200: { description: "Updated" }, 404: { description: "Tenant not found" } }
				}
			},
			"/api/v1/tenant/migrate": {
				post: {
					tags: ["Tenant - Dedicated DB"], security: [{ bearerAuth: [] }],
					summary: "Migrate an existing shared org to a dedicated DB (Admin)",
					description: "Pass ?dryRun=1 for a per-collection count + cross-org conflict report without moving data.",
					parameters: [{ in: "query", name: "dryRun", required: false, schema: { type: "string", enum: ["1", "true"] } }],
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/TenantMigratePayload" } } } },
					responses: { 200: { description: "OK (dry-run report or migration result)" }, 409: { description: "Cross-org conflicts — resolve or pass force:true" } }
				}
			},
			"/api/v1/tenant/{tenantCode}/owner": {
				get: {
					tags: ["Tenant - Dedicated DB"], security: [{ bearerAuth: [] }],
					summary: "Read the owner HR profile from a dedicated tenant (Admin)",
					parameters: [{ in: "path", name: "tenantCode", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK ({ found, owner })" }, 404: { description: "Tenant not found" } }
				},
				patch: {
					tags: ["Tenant - Dedicated DB"], security: [{ bearerAuth: [] }],
					summary: "Update owner HR profile (name/email/contact) inside a dedicated tenant (Admin)",
					parameters: [{ in: "path", name: "tenantCode", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/TenantOwnerUpdatePayload" } } } },
					responses: { 200: { description: "Updated" }, 404: { description: "Tenant or owner not found" }, 409: { description: "Email already used in this tenant" } }
				}
			},
			"/api/v1/tenant/{tenantCode}/reset-owner-password": {
				post: {
					tags: ["Tenant - Dedicated DB"], security: [{ bearerAuth: [] }],
					summary: "Reset the owner HR password inside a dedicated tenant (Admin)",
					parameters: [{ in: "path", name: "tenantCode", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/TenantResetPasswordPayload" } } } },
					responses: { 200: { description: "Password reset" }, 400: { description: "No owner email recorded / weak password" }, 404: { description: "Tenant or owner not found" } }
				}
			},
			"/api/v1/tenant/{tenantCode}": {
				delete: {
					tags: ["Tenant - Dedicated DB"], security: [{ bearerAuth: [] }],
					summary: "Deprovision a dedicated tenant (Admin)",
					description: "Stops the instance and removes the routing row. Pass ?dropData=1 to also DROP the database (irreversible).",
					parameters: [
						{ in: "path", name: "tenantCode", required: true, schema: { type: "string" } },
						{ in: "query", name: "dropData", required: false, schema: { type: "string", enum: ["1", "true"] } }
					],
					responses: { 200: { description: "Removed" }, 404: { description: "Tenant not found" } }
				}
			},
			"/api/v1/tenant/directory/reconcile": {
				post: {
					tags: ["Tenant - Dedicated DB"], security: [{ bearerAuth: [] }],
					summary: "Rebuild the TenantDirectory index (email/mobile → tenant) used by home-realm-discovery login (Admin)",
					description: "Sweeps all dedicated tenant DBs and re-syncs the control-plane directory. Run after direct DB edits or if login lookups seem stale.",
					responses: { 200: { description: "Directory reconciled" } }
				}
			},
			"/api/v1/branding": {
				get: {
					tags: ["Branding"],
					security: [{ bearerAuth: [] }],
					summary: "Get effective branding for the caller's org (logo, colors) — walks the parent tree for inheritance",
					responses: { 200: { description: "Branding" } }
				}
			},
			"/api/v1/secure-file": {
				get: {
					tags: ["Secure Files"],
					security: [{ bearerAuth: [] }],
					summary: "Serve a protected uploaded document (tax proofs, Form 16 Part A, etc.) — ownership-checked",
					parameters: [{ in: "query", name: "path", required: true, schema: { type: "string" }, description: "Relative path under /uploads, e.g. tax-proofs/<declarationId>/<file>" }],
					responses: { 200: { description: "File stream" }, 400: { description: "path is required / not a protected document path" } }
				}
			},
			/* ================= AUTH ROUTES ================= */
			/* ================= PLANS & SUBSCRIPTIONS (DigitalBrandAI super-admin only) ================= */
			"/api/v1/plan": {
				get: {
					tags: ["Plans & Subscriptions"],
					security: [{ bearerAuth: [] }],
					summary: "List all subscription plans (ordered)",
					responses: { 200: { description: "{ success, data: [Plan] }" } }
				},
				post: {
					tags: ["Plans & Subscriptions"],
					security: [{ bearerAuth: [] }],
					summary: "Create a new plan tier",
					requestBody: { required: true, content: { "application/json": { schema: {
						type: "object",
						required: ["name"],
						properties: {
							name:             { type: "string", example: "Premium" },
							code:             { type: "string", description: "Stable code; auto-slugified from name when omitted. Immutable after create." },
							description:      { type: "string" },
							order:            { type: "integer", default: 0 },
							isActive:         { type: "boolean", default: true },
							isDefault:        { type: "boolean", description: "Plan assigned to new orgs with no explicit plan (only one default; setting it clears others)" },
							features:         { type: "object", description: "Map featureKey -> boolean. Keys: whatsappEnabled, emailEnabled, smsEnabled, visitTrackingEnabled, shiftsEnabled, auditEnabled", additionalProperties: { type: "boolean" } },
							quotas:           { type: "object", description: "Map quotaKey -> number|null (null = unlimited). Keys: whatsappPerMonth, emailPerMonth, smsPerMonth, storageMB, maxEmployees, maxGroupCompanies, maxHierarchyDepth", additionalProperties: { type: "integer", nullable: true } },
							suspensionPolicy: { type: "string", enum: ["BlockAll", "BlockHRAdmin", "WarnOnly"], default: "BlockAll" },
							trialDays:        { type: "integer", default: 0 },
							notes:            { type: "string" }
						}
					} } } },
					responses: { 201: { description: "Plan created" }, 400: { description: "Validation error / duplicate code" } }
				}
			},
			"/api/v1/plan/registry": {
				get: {
					tags: ["Plans & Subscriptions"],
					security: [{ bearerAuth: [] }],
					summary: "Feature + quota registry — the dimensions the Plans editor renders dynamically",
					responses: { 200: { description: "{ success, data: { features: [...], quotas: [...] } }" } }
				}
			},
			"/api/v1/plan/usage/{organizationID}": {
				get: {
					tags: ["Plans & Subscriptions"],
					security: [{ bearerAuth: [] }],
					summary: "Current-month metered usage for an org (whatsapp/email/... counters)",
					parameters: [{ name: "organizationID", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "{ success, data: { period, usage } }" } }
				}
			},
			"/api/v1/plan/{id}": {
				patch: {
					tags: ["Plans & Subscriptions"],
					security: [{ bearerAuth: [] }],
					summary: "Update a plan (code is immutable to keep org.plan refs stable)",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					requestBody: { required: true, content: { "application/json": { schema: {
						type: "object",
						properties: {
							name:             { type: "string" },
							description:      { type: "string" },
							order:            { type: "integer" },
							isActive:         { type: "boolean" },
							isDefault:        { type: "boolean" },
							features:         { type: "object", additionalProperties: { type: "boolean" } },
							quotas:           { type: "object", additionalProperties: { type: "integer", nullable: true } },
							suspensionPolicy: { type: "string", enum: ["BlockAll", "BlockHRAdmin", "WarnOnly"] },
							trialDays:        { type: "integer" },
							notes:            { type: "string" }
						}
					} } } },
					responses: { 200: { description: "Plan updated" }, 404: { description: "Not found" } }
				},
				delete: {
					tags: ["Plans & Subscriptions"],
					security: [{ bearerAuth: [] }],
					summary: "Delete a plan (blocked if any org is on it or it is the default)",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" }, 409: { description: "In use / is default" } }
				}
			},
			"/api/auth/employee/login": {
				post: {
					tags: ["Auth - Employee"],
					summary: "Employee Login",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/LoginPayload" } } } },
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: { $ref: "#/components/schemas/EmployeeLoginResponse" }
								}
							}
						}
					}
				}
			},
			"/api/auth/HR/login": {
				post: {
					tags: ["Auth - HR"],
					summary: "HR Login",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/LoginPayload" } } } },
					responses: { 200: { description: "Success" } }
				}
			},
			"/api/auth/admin/login": {
				post: {
					tags: ["Auth - Admin"],
					summary: "Admin Login",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/LoginPayload" } } } },
					responses: { 200: { description: "Success" } }
				}
			},

			"/api/auth/employee/forgot-password": {
				post: {
					tags: ["Auth - Employee"],
					summary: "Forgot Password",
					description: "Initiates password reset process. Sends an email with a reset link and OTP.",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/ForgotPasswordPayload" } } } },
					responses: {
						200: { description: "Reset email sent successfully" },
						401: { description: "Email not found" }
					}
				}
			},
			"/api/auth/employee/verify-otp": {
				post: {
					tags: ["Auth - Employee"],
					summary: "Verify Password Reset OTP",
					description: "Verifies the OTP sent to the employee's email.",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/VerifyOTPPayload" } } } },
					responses: {
						200: { description: "OTP verified successfully", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, token: { type: "string", description: "Reset Token" } } } } } },
						400: { description: "Invalid or expired OTP" }
					}
				}
			},
			"/api/auth/employee/reset-password/{token}": {
				post: {
					tags: ["Auth - Employee"],
					summary: "Reset Password",
					description: "Resets the employee's password using the token received after OTP verification or from the email link.",
					parameters: [{ in: "path", name: "token", required: true, schema: { type: "string" }, description: "Reset Token" }],
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/ResetPasswordPayload" } } } },
					responses: {
						200: { description: "Password reset successful" },
						404: { description: "Invalid or expired token" }
					}
				}
			},

			/* ================= SIDEBAR CONFIG ROUTES ================= */
			"/api/v1/admin/sidebar-config/{role}": {
				get: {
					tags: ["Admin - Sidebar"],
					security: [{ bearerAuth: [] }],
					summary: "Get Sidebar Configuration for a Role",
					description: "Returns the sidebar config for the given role. The response is filtered server-side by two factors:\n\n1. **Platform filter** (`?platform=mobile|web`): items whose `platforms` field is `'both'` or matches the query param are returned. Mobile apps MUST pass `platform=mobile`.\n\n2. **Org-level feature gates**: when the caller is a consumer (Manager/Employee/HR — anyone whose token sets `req.ORGID`), items tied to a disabled org feature are stripped automatically. Current gates:\n   - `attd-approvals` (Manager) — removed when `WorkingHours.attendanceApprovalEnabled === false` for the caller's org.\n\n   Admins editing the config (no ORGID on token) always receive the full unfiltered list.\n\n3. **Reset escape hatch** (Admin only): `?reset=true` wipes any stored config for that role and returns fresh defaults — useful when a new sidebar item ships but the stored snapshot is stale.",
					parameters: [
						{ in: "path", name: "role", required: true, schema: { type: "string", enum: ["Admin", "HR", "Employee", "Manager"] } },
						{ in: "query", name: "platform", schema: { type: "string", enum: ["mobile", "web"] }, description: "Filters items by `platforms` field. Omit for unfiltered. Mobile app must send 'mobile'." },
						{ in: "query", name: "reset", schema: { type: "string", enum: ["true"] }, description: "Admin only — delete the stored config for this role and return defaults." }
					],
					responses: {
						200: { description: "Success", content: { "application/json": { schema: { $ref: "#/components/schemas/SidebarConfig" } } } }
					}
				},
				put: {
					tags: ["Admin - Sidebar"],
					security: [{ bearerAuth: [] }],
					summary: "Update Sidebar Configuration for a Role",
					parameters: [{ in: "path", name: "role", required: true, schema: { type: "string", enum: ["Admin", "HR", "Employee", "Manager"] } }],
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/SidebarConfig" } } } },
					responses: { 200: { description: "Updated successfully" } }
				}
			},

			/* ================= SHIFT MANAGEMENT ROUTES ================= */
			"/api/v1/shifts/all": {
				get: {
					tags: ["Shift Management"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Shifts",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/shifts/active": {
				get: {
					tags: ["Shift Management"],
					security: [{ bearerAuth: [] }],
					summary: "Get Active Shifts",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/shifts/{shiftID}": {
				get: {
					tags: ["Shift Management"],
					security: [{ bearerAuth: [] }],
					summary: "Get Shift by ID",
					parameters: [{ in: "path", name: "shiftID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				},
				put: {
					tags: ["Shift Management"],
					security: [{ bearerAuth: [] }],
					summary: "Update Shift",
					parameters: [{ in: "path", name: "shiftID", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Shift" } } } },
					responses: { 200: { description: "Updated" } }
				},
				delete: {
					tags: ["Shift Management"],
					security: [{ bearerAuth: [] }],
					summary: "Delete Shift",
					parameters: [{ in: "path", name: "shiftID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" } }
				}
			},
			"/api/v1/shifts/assign": {
				post: {
					tags: ["Shift Management"],
					security: [{ bearerAuth: [] }],
					summary: "Assign Shift to Employee",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/ShiftAssignment" } } } },
					responses: { 200: { description: "Assigned" } }
				}
			},

			/* ================= SHIFT SWAP MANAGEMENT ROUTES ================= */
			"/api/v1/shift-swap/cancel/{id}": {
				patch: {
					tags: ["Shift Swap"],
					security: [{ bearerAuth: [] }],
					summary: "Cancel Own Shift Swap Request",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Cancelled" } }
				}
			},
			"/api/v1/shift-swap/approve/{id}": {
				put: {
					tags: ["Shift Swap"],
					security: [{ bearerAuth: [] }],
					summary: "HR/Admin Approve Shift Swap Request",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/HRApproveSwapPayload" } } } },
					responses: { 200: { description: "Approved" } }
				}
			},

			/* ================= COMP-OFF REQUEST ROUTES ================= */
			"/api/v1/comp-off-request/": {
				get: {
					tags: ["Comp-Off Request"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Comp-Off Requests (HR/Admin/Manager)",
					description: "Admin sees all requests; Manager sees their reporting team's requests.",
					responses: { 200: { description: "OK" } }
				},
				post: {
					tags: ["Comp-Off Request"],
					security: [{ bearerAuth: [] }],
					summary: "Create Manual Comp-Off Request (HR/Admin)",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeId", "workedDate", "dayType"],
									properties: {
										employeeId: { type: "string" },
										workedDate: { type: "string", format: "date" },
										dayType: { type: "string", enum: ["Weekly-Off", "Holiday"] },
										compOffDays: { type: "number", example: 1.0 },
										remark: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Created" } }
				}
			},

			/* ================= VISIT TRACKING ROUTES ================= */
			"/api/v1/visit-schedule/create": {
				post: {
					tags: ["Visit Tracking - Schedules"],
					security: [{ bearerAuth: [] }],
					summary: "Create Visit Schedule",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { employeeID: { type: "string" }, locationID: { type: "string" }, date: { type: "string", format: "date" } } } } } },
					responses: { 201: { description: "Created" } }
				}
			},
			"/api/v1/visit-schedule/bulk-create": {
				post: {
					tags: ["Visit Tracking - Schedules"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Create Visit Schedules",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { assignments: { type: "array", items: { type: "object", properties: { employeeID: { type: "string" }, locationID: { type: "string" }, date: { type: "string", format: "date" } } } } } } } } },
					responses: { 201: { description: "Created" } }
				}
			},
			"/api/v1/visit-schedule/report": {
				post: {
					tags: ["Visit Tracking - Schedules"],
					security: [{ bearerAuth: [] }],
					summary: "Submit a self-initiated visit report (Employee)",
					description: "Employee-initiated ad-hoc field visit report ('New Report'): one or more clients (existing zones and/or free-typed names), an optional remark, and a selfie captured live from the camera. Default mode ('instant', or omitted) files it in one shot — no separate check-in/check-out — landing in the manager/HR approval queue (verificationStatus = Pending-Manual). mode:'start' saves the same report as status='Visit-Started' instead, to be closed later via POST /:id/check-out (see that endpoint — it now supports visits with no clientLocationID). Selfie requirement is resolved from the org's visitReportConfig.selfieRequired, escalated to mandatory if any selected client zone's visitConfig.photoRequired === 'mandatory'. Geofence distance is computed against the first selected existing zone. Approver is frozen from the org's visitReportConfig.approverMode (Manager / HR / SpecificHR). The response's checkIn.device (if non-empty) is resolved server-side from the employee's own HR-approved registered device — never something the client sends.",
					requestBody: {
						required: true,
						content: { "application/json": { schema: {
							type: "object",
							required: ["clients"],
							properties: {
								clients: {
									type: "array",
									description: "At least one entry. Existing zone → set clientLocationID; typed name → set name only.",
									items: { type: "object", properties: {
										clientLocationID: { type: "string", nullable: true, description: "ClientLocation _id, or null for a free-typed client" },
										name: { type: "string", description: "Client display name (required when clientLocationID is null)" }
									} }
								},
								remark: { type: "string", description: "Optional description / remark for the visit" },
								selfie: { type: "string", description: "Base64 data URI of the live-captured selfie (e.g. 'data:image/jpeg;base64,...'). Required only when selfie policy resolves to mandatory." },
								lat: { type: "number", nullable: true, description: "Employee latitude at capture time (for geofence distance)" },
								lng: { type: "number", nullable: true, description: "Employee longitude at capture time" },
								mode: { type: "string", enum: ["instant", "start"], default: "instant", description: "'instant' (default) = one-shot report, unchanged behavior. 'start' = leaves the visit Visit-Started so it can be closed later with a real check-out and duration." }
							}
						} } }
					},
					responses: {
						201: { description: "Visit report submitted for approval", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, message: { type: "string" }, data: { $ref: "#/components/schemas/VisitSchedule" } } } } } },
						400: { description: "No clients / selfie required but missing" },
						403: { description: "Not an employee token" }
					}
				}
			},
			"/api/v1/attendance/selfie-policy": {
				get: {
					tags: ["Attendance - Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Get resolved selfie policy for the logged-in employee",
					description: "Pre-flight for the mobile/web client. Returns whether a selfie is mandatory or optional for check-in, check-out, and self-initiated visit reports, plus the capture source (camera-only vs allow-upload). Resolution order for check-in/out: Designation override → Department override → Org attendanceConfig (photoRequired + photoRequiredFor Always/FieldOnly). Check-out only mandatory when requirePhotoOnCheckout is also on. Visit-report from visitReportConfig.selfieRequired (a selected zone with visitConfig.photoRequired='mandatory' can still escalate optional→required at submit time).",
					responses: {
						200: { description: "Resolved policy", content: { "application/json": { schema: {
							type: "object",
							properties: {
								success: { type: "boolean", example: true },
								data: { type: "object", properties: {
									attendanceMode: { type: "string", example: "Field" },
									selfieSource: { type: "string", enum: ["camera", "any"], description: "'camera' = live camera only (gallery/upload disabled); 'any' = allow picking an existing image" },
									checkIn: { type: "string", enum: ["mandatory", "optional"] },
									checkOut: { type: "string", enum: ["mandatory", "optional"] },
									visitReport: { type: "string", enum: ["mandatory", "optional"] }
								} }
							}
						} } } }
					}
				}
			},

			"/api/v1/employee/all": {
				get: {
					tags: ["Employee Operations"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Employees",
					description: "Retrieve a list of all employees, scoped to the caller's org tree (own org + descendants + ancestors) plus any explicit multi-org grant. Admin sees every org unless organizationID is given. The canonical employee-list endpoint — GET /api/v1/admin/employee/all is a deprecated duplicate of the same handler.",
					parameters: [
						{ in: "query", name: "status", schema: { type: "string", enum: ["Active", "Inactive", "On Leave"] }, description: "Filter employees by status" },
						{ in: "query", name: "organizationID", schema: { type: "string" }, description: "Scope to this org + its descendants + ancestors" },
						{ in: "query", name: "exactOrg", schema: { type: "boolean" }, description: "With organizationID, scope strictly to that org only (no ancestor/descendant rollup)" },
						{ in: "query", name: "hrID", schema: { type: "string" }, description: "Scope to this HR's own org tree" },
						{ in: "query", name: "employeeID", schema: { type: "string" }, description: "Fetch a single employee by ID (also used as a by-ID detail lookup)" },
						{ in: "query", name: "search", schema: { type: "string" }, description: "Matches name/email/empCode/contact/aadhar/PAN/UAN" },
						{ in: "query", name: "page", schema: { type: "integer" } },
						{ in: "query", name: "limit", schema: { type: "integer" } }
					],
					responses: {
						200: {
							description: "Successfully retrieved employees",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean", example: true },
											total: { type: "integer", example: 120 },
											page: { type: "integer", example: 1 },
											limit: { type: "integer", example: 100 },
											totalPages: { type: "integer", example: 2 },
											pagination: {
												type: "object",
												properties: {
													total: { type: "integer", example: 120 },
													page: { type: "integer", example: 1 },
													limit: { type: "integer", example: 100 },
													pages: { type: "integer", example: 2 }
												}
											},
											data: {
												type: "array",
												items: { $ref: "#/components/schemas/DetailedEmployee" }
											}
										}
									}
								}
							}
						}
					}
				}
			},

			/* ================= DASHBOARD ROUTES ================= */
			"/api/v1/dashboard/subscription-status": {
				get: {
					tags: ["Dashboard"],
					security: [{ bearerAuth: [] }],
					summary: "Subscription warning banner status (trial ending, seat limit near/over, etc.) for the caller's org",
					description: "DigitalBrandAI super-admin (no org context) always returns show:false — nothing to warn about.",
					responses: { 200: { description: "{ isAdmin, show, ...warning detail }" } }
				}
			},

			/* ================= DASHBOARD CUSTOMIZATION (My Default / Saved Views / Org Template) ================= */
			"/api/v1/dashboard/views/{dashboardKey}": {
				get: {
					tags: ["Dashboard"],
					security: [{ bearerAuth: [] }],
					summary: "Get this user's saved dashboard views + effective layout",
					description: "Self-scoped by the caller's userId/userType — one route serves Admin, HR, and Manager dashboards alike. Returns the caller's saved views, which one is active, the org template (if any, not for 'admin'), and effectiveLayout (active view, else org template, else null meaning render the hardcoded My Default).",
					parameters: [{ in: "path", name: "dashboardKey", required: true, schema: { type: "string", enum: ["admin", "hr", "manager"] } }],
					responses: { 200: { description: "{ views[], activeViewId, effectiveLayout, orgTemplate }" } }
				},
				post: {
					tags: ["Dashboard"],
					security: [{ bearerAuth: [] }],
					summary: "Save the current draft as a new named dashboard view (becomes active)",
					parameters: [{ in: "path", name: "dashboardKey", required: true, schema: { type: "string", enum: ["admin", "hr", "manager"] } }],
					requestBody: { content: { "application/json": { schema: { type: "object", required: ["name", "mode"], properties: { name: { type: "string", maxLength: 40 }, mode: { type: "string", enum: ["lightweight", "heavy"] }, widgets: { type: "array", items: { type: "object", properties: { id: { type: "string" }, visible: { type: "boolean" }, order: { type: "number" }, size: { type: "string", enum: ["sm", "md", "lg"] } } } } } } } } },
					responses: { 200: { description: "View saved" }, 400: { description: "Missing/invalid name or mode" } }
				}
			},
			"/api/v1/dashboard/views/{dashboardKey}/{viewId}": {
				put: {
					tags: ["Dashboard"],
					security: [{ bearerAuth: [] }],
					summary: "Update an existing saved dashboard view (re-save or rename)",
					parameters: [
						{ in: "path", name: "dashboardKey", required: true, schema: { type: "string", enum: ["admin", "hr", "manager"] } },
						{ in: "path", name: "viewId", required: true, schema: { type: "string" } }
					],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { name: { type: "string", maxLength: 40 }, mode: { type: "string", enum: ["lightweight", "heavy"] }, widgets: { type: "array", items: { type: "object", properties: { id: { type: "string" }, visible: { type: "boolean" }, order: { type: "number" }, size: { type: "string", enum: ["sm", "md", "lg"] } } } } } } } } },
					responses: { 200: { description: "View saved" }, 404: { description: "View not found" } }
				},
				delete: {
					tags: ["Dashboard"],
					security: [{ bearerAuth: [] }],
					summary: "Delete a saved dashboard view",
					parameters: [
						{ in: "path", name: "dashboardKey", required: true, schema: { type: "string", enum: ["admin", "hr", "manager"] } },
						{ in: "path", name: "viewId", required: true, schema: { type: "string" } }
					],
					responses: { 200: { description: "View deleted" } }
				}
			},
			"/api/v1/dashboard/views/{dashboardKey}/deactivate": {
				post: {
					tags: ["Dashboard"],
					security: [{ bearerAuth: [] }],
					summary: "Revert to My Default (deactivate any active saved view, none deleted)",
					parameters: [{ in: "path", name: "dashboardKey", required: true, schema: { type: "string", enum: ["admin", "hr", "manager"] } }],
					responses: { 200: { description: "Reverted to My Default" } }
				}
			},
			"/api/v1/dashboard/views/{dashboardKey}/{viewId}/activate": {
				post: {
					tags: ["Dashboard"],
					security: [{ bearerAuth: [] }],
					summary: "Switch the active saved dashboard view",
					parameters: [
						{ in: "path", name: "dashboardKey", required: true, schema: { type: "string", enum: ["admin", "hr", "manager"] } },
						{ in: "path", name: "viewId", required: true, schema: { type: "string" } }
					],
					responses: { 200: { description: "Switched view" }, 404: { description: "View not found" } }
				}
			},
			"/api/v1/dashboard/template/{dashboardKey}": {
				put: {
					tags: ["Dashboard"],
					security: [{ bearerAuth: [] }],
					summary: "Publish the caller's current draft as the org-wide default dashboard (HR/Manager)",
					description: "Self-scoped by req.ORGID. 400s for dashboardKey 'admin' — the Admin dashboard has no org context/template concept.",
					parameters: [{ in: "path", name: "dashboardKey", required: true, schema: { type: "string", enum: ["hr", "manager"] } }],
					requestBody: { content: { "application/json": { schema: { type: "object", required: ["mode"], properties: { mode: { type: "string", enum: ["lightweight", "heavy"] }, widgets: { type: "array", items: { type: "object", properties: { id: { type: "string" }, visible: { type: "boolean" }, order: { type: "number" }, size: { type: "string", enum: ["sm", "md", "lg"] } } } } } } } } },
					responses: { 200: { description: "Published as the organization default" }, 400: { description: "No organization context to publish a template for" } }
				},
				delete: {
					tags: ["Dashboard"],
					security: [{ bearerAuth: [] }],
					summary: "Unpublish the org-wide default dashboard template",
					parameters: [{ in: "path", name: "dashboardKey", required: true, schema: { type: "string", enum: ["hr", "manager"] } }],
					responses: { 200: { description: "Organization default removed" }, 400: { description: "No organization context" } }
				}
			},

			/* ================= MANAGER ROUTES ================= */
			"/api/v1/manager/update-team-weekly-offs": {
				patch: {
					tags: ["Manager"],
					security: [{ bearerAuth: [] }],
					summary: "Update Team Member Weekly Offs",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/UpdateTeamWeeklyOffsPayload" } } } },
					responses: { 200: { description: "Updated" } }
				}
			},
			"/api/v1/manager/bulk-update-weekly-offs": {
				patch: {
					tags: ["Manager"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Update Team Weekly Offs",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/BulkUpdateWeeklyOffsPayload" } } } },
					responses: { 200: { description: "Updated" } }
				}
			},
			"/api/v1/manager/update-team-member": {
				patch: {
					tags: ["Manager"],
					security: [{ bearerAuth: [] }],
					summary: "Update Team Member Details (Manager Limited Fields)",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/ManagerUpdateTeamMemberPayload" } } } },
					responses: { 200: { description: "Updated" } }
				}
			},

			/* ================= ATTENDANCE ROUTES ================= */
			"/api/v1/attendance/check-in": {
				post: {
					tags: ["Attendance - Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Employee Check-in (Supports Multiple Sessions)",
					description: "Record employee check-in. Supports multiple check-ins per day - creates a new session if previous session is closed. Returns FILO (First In Last Out) times, total working hours, and session count. **Validations**: (1) Cannot check-in if already checked in - must check-out first. (2) Must wait at least 1 minute after check-out before next check-in.",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/CheckInPayload" } } } },
					responses: {
						200: {
							description: "Check-in successful",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean", example: true },
											message: { type: "string", example: "Check-in recorded successfully (new session)" },
											data: {
												type: "object",
												properties: {
													totalWorkingHours: { type: "number", example: 3.5, description: "Total hours from all sessions" },
													checkInCount: { type: "integer", example: 2, description: "Number of check-in sessions today" },
													firstCheckIn: { type: "string", format: "date-time", description: "First check-in time of the day (FILO)" },
													lastCheckOut: { type: "string", format: "date-time", nullable: true, description: "Last check-out time (null if active session)" },
													hasActiveSession: { type: "boolean", example: true, description: "True if currently checked in" },
													status: { type: "string", example: "Check-In" }
												}
											}
										}
									}
								}
							}
						},
						400: {
							description: "Validation error",
							content: {
								"application/json": {
									examples: {
										doubleCheckIn: {
											summary: "Double check-in attempt",
											value: { success: false, message: "You already have an active check-in. Please check out first before checking in again." }
										},
										oneMinuteGap: {
											summary: "Check-in too soon after check-out",
											value: { success: false, message: "Please wait at least 1 minute after check-out before checking in again." }
										}
									}
								}
							}
						}
					}
				}
			},
			"/api/v1/attendance/check-out": {
				post: {
					tags: ["Attendance - Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Employee Check-out (Supports Multiple Sessions)",
					description: "Record employee check-out for the current active session. Returns FILO (First In Last Out) times and total working hours from all sessions. **Validation**: Cannot check-out if no active check-in exists.",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/CheckInPayload" } } } },
					responses: {
						200: {
							description: "Check-out successful",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean", example: true },
											message: { type: "string", example: "Check-out recorded successfully" },
											data: {
												type: "object",
												properties: {
													totalWorkingHours: { type: "number", example: 7.5, description: "Total hours from all sessions" },
													checkInCount: { type: "integer", example: 2, description: "Number of sessions today" },
													firstCheckIn: { type: "string", format: "date-time", description: "First check-in time of the day (FILO)" },
													lastCheckOut: { type: "string", format: "date-time", description: "Last check-out time (FILO)" },
													hasActiveSession: { type: "boolean", example: false, description: "False after successful check-out" },
													status: { type: "string", example: "Check-Out" }
												}
											}
										}
									}
								}
							}
						},
						400: {
							description: "No active check-in",
							content: {
								"application/json": {
									example: { success: false, message: "No active check-in found. Please check in first before checking out." }
								}
							}
						},
						404: {
							description: "No attendance record found",
							content: {
								"application/json": {
									example: { success: false, message: "No attendance record found for this date. Please check in first." }
								}
							}
						}
					}
				}
			},
			"/api/v1/attendance/today": {
				get: {
					tags: ["Attendance - Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Get Today's Attendance (with FILO data)",
					description: "Retrieve today's attendance record including all sessions, FILO times, total working hours, and active session status.",
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											data: {
												type: "object",
												properties: {
													logs: { type: "array", description: "All check-in/out sessions for today" },
													totalWorkingHours: { type: "number" },
													checkInCount: { type: "integer" },
													firstCheckIn: { type: "string", format: "date-time" },
													lastCheckOut: { type: "string", format: "date-time", nullable: true },
													hasActiveSession: { type: "boolean" },
													status: { type: "string", enum: ["Check-In", "Check-Out", "No Check-In"] }
												}
											}
										}
									}
								}
							}
						}
					}
				}
			},
			"/api/v1/attendance/my-attendance": {
				get: {
					tags: ["Attendance - Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Get My Attendance History",
					description: "Returns attendance records merged with approved leave virtual records and approved WFH/OD virtual records. Each record includes timing (firstCheckIn, lastCheckOut, totalWorkingHours), status, late/earlyGoing flags, and linked WFH/OD request details. WFH days with no check-in appear as virtual records with isWFHOD=true.",
					parameters: [
						{ in: "query", name: "startDate", schema: { type: "string", format: "date" }, description: "Start date filter (YYYY-MM-DD)" },
						{ in: "query", name: "endDate", schema: { type: "string", format: "date" }, description: "End date filter (YYYY-MM-DD)" },
						{ in: "query", name: "approvalStatus", schema: { type: "string", enum: ["Pending", "Approved", "Rejected"] }, description: "Filter by attendance approval status" }
					],
					responses: {
						200: {
							description: "Merged attendance + leave + WFH/OD records",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											data: {
												type: "array",
												items: {
													type: "object",
													properties: {
														_id: { type: "string" },
														date: { type: "string", format: "date-time" },
														status: { type: "string", enum: ["Present", "Absent", "Half Day", "Leave", "WFH", "OD", "CO", "CW", "Check-In", "Incomplete", "No Check-In"] },
														firstCheckIn: { type: "string", format: "date-time", nullable: true },
														lastCheckOut: { type: "string", format: "date-time", nullable: true },
														totalWorkingHours: { type: "number" },
														hasActiveSession: { type: "boolean" },
														late: { type: "boolean" },
														earlyGoing: { type: "boolean" },
														minutesLate: { type: "number" },
														minutesEarly: { type: "number" },
														isHoliday: { type: "boolean" },
														isLeave: { type: "boolean", description: "Virtual leave record — no physical attendance" },
														isWFHOD: { type: "boolean", description: "Virtual WFH/OD record — approved but no check-in" },
														wfhodDetails: {
															type: "object",
															nullable: true,
															properties: {
																requestType: { type: "string", enum: ["WFH", "OD"] },
																reason: { type: "string" },
																clientLocation: { type: "string" },
																approvedByName: { type: "string" },
																approvedAt: { type: "string", format: "date-time" }
															}
														},
														leaveDetails: {
															type: "object",
															nullable: true,
															properties: {
																reason: { type: "string" },
																type: { type: "object", description: "LeaveType document" }
															}
														}
													}
												}
											}
										}
									}
								}
							}
						}
					}
				}
			},
			"/api/v1/attendance/admin/check-in": {
				post: {
					tags: ["Attendance - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Admin Mark Check-in",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/AdminCheckActionPayload" } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/attendance/admin/check-out": {
				post: {
					tags: ["Attendance - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Admin Mark Check-out",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/AdminCheckActionPayload" } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/attendance/all": {
				get: {
					tags: ["Attendance - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Attendance Records",
					parameters: [
						{ in: "query", name: "employeeID", schema: { type: "string" } },
						{ in: "query", name: "startDate", schema: { type: "string" } },
						{ in: "query", name: "endDate", schema: { type: "string" } },
						{ in: "query", name: "status", schema: { type: "string" } }
					],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/attendance/day-status": {
				get: {
					tags: ["Attendance - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Get Present/Absent/Weekly-Off Day Status (paginated)",
					description: "Server-paginated per-employee day classification backing the Present/Absent/Weekly-Off Today dashboards. Every active employee in scope is classified for the given `date` as Present (with On Time/Late/Exempt sub-state), Weekly Off, or Absent (Not Punched) — holidays and approved-leave days are excluded from all three buckets. `counts` reflects the FULL org+search+date-scoped set, not just the returned page.",
					parameters: [
						{ in: "query", name: "date", schema: { type: "string", format: "date", example: "2026-08-24" }, description: "Day to classify. Defaults to server 'today' if omitted — callers should always pass this explicitly." },
						{ in: "query", name: "organizationID", schema: { type: "string" }, description: "Specific org (rolls up self+descendants+ancestors). Omit or 'all' for the caller's full authorized scope." },
						{ in: "query", name: "view", schema: { type: "string", enum: ["present", "absent", "weekly-off"], default: "present" }, description: "Which bucket to return rows for." },
						{ in: "query", name: "status", schema: { type: "string", enum: ["all", "on-time", "late", "exempt"], default: "all" }, description: "Sub-filter within view=present only; ignored for absent/weekly-off." },
						{ in: "query", name: "search", schema: { type: "string" }, description: "Matches firstname/lastname/empCode." },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 50 }, description: "Capped at 500." }
					],
					responses: {
						200: {
							description: "OK",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean", example: true },
											data: { type: "array", items: { type: "object" } },
											pagination: { type: "object", properties: { total: { type: "integer" }, page: { type: "integer" }, limit: { type: "integer" }, pages: { type: "integer" } } },
											counts: { type: "object", properties: { present: { type: "integer" }, onTime: { type: "integer" }, late: { type: "integer" }, exempt: { type: "integer" }, notPunched: { type: "integer" }, weeklyOff: { type: "integer" } } }
										}
									}
								}
							}
						}
					}
				}
			},
			"/api/v1/attendance/admin/bulk-check-in-range": {
				post: {
					tags: ["Attendance - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Check-in for Date Range",
					description: "Mark attendance for multiple employees across a range of dates. Skips weekly-offs, leaves, and holidays.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeIDs", "startDate", "endDate"],
									properties: {
										employeeIDs: { type: "array", items: { type: "string" } },
										startDate: { type: "string", format: "date" },
										endDate: { type: "string", format: "date" },
										time: { type: "string", example: "09:00" },
										location: { type: "string" },
										remark: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Processed" } }
				}
			},
			"/api/v1/attendance/admin/bulk-check-out-range": {
				post: {
					tags: ["Attendance - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Check-out for Date Range",
					description: "Mark check-out for multiple employees across a range of dates. Skips weekly-offs, leaves, and holidays.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeIDs", "startDate", "endDate"],
									properties: {
										employeeIDs: { type: "array", items: { type: "string" } },
										startDate: { type: "string", format: "date" },
										endDate: { type: "string", format: "date" },
										time: { type: "string", example: "18:00" },
										location: { type: "string" },
										remark: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Processed" } }
				}
			},

			/* ================= EMPLOYEE ROUTES ================= */
			"/api/v1/employee/by-employee": {
				get: {
					tags: ["Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Get My Profile",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/employee/org-chart": {
				get: {
					tags: ["Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Org Chart (People View) — node-centered",
					description: "Returns one employee (`self`) plus one level up (their primary manager, `reportingManagerIDs[0]`) and one level down (direct reports), with the manager's other direct reports as `peers` for lateral navigation. **One endpoint for every role** — Admin, Owner, HR, Manager and Employee all call this same URL; the token decides what comes back (own accessible org tree for HR/Manager/Employee, unrestricted for Admin). Omit `employeeID` to default to the caller's own record, or — for a caller with no linked Employee record (Admin/Owner) — the top of their accessible tree. Each returned node also carries `directReportsCount` (for the expand-affordance badge) and `isCrossOrg` (relative to `self`'s organization).",
					parameters: [
						{ name: "employeeID", in: "query", schema: { type: "string" }, description: "Employee to center the chart on. Defaults to the caller's own record, or the top of their accessible tree." },
						{ name: "organizationID", in: "query", schema: { type: "string" }, description: "Scope the default root (when employeeID is omitted) to this organization. Ignored if outside the caller's scope. Takes priority over defaulting to the caller's own record." },
						{ name: "department", in: "query", schema: { type: "string" }, description: "Scope the default root (when employeeID is omitted) to this department. Takes priority over defaulting to the caller's own record." }
					],
					responses: {
						200: { description: "OK", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean", example: true }, data: { type: "object", properties: { self: { type: "object", nullable: true }, manager: { type: "object", nullable: true }, peers: { type: "array", items: { type: "object" } }, directReports: { type: "array", items: { type: "object" } } } } } } } } },
						400: { description: "Invalid employeeID" },
						403: { description: "Forbidden – employeeID outside caller's org scope" },
						404: { description: "Employee not found" }
					}
				}
			},
			"/api/v1/employee/photo": {
				post: {
					tags: ["Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Upload / Update Employee Profile Photo",
					description: "Uploads a profile picture as **raw binary multipart** (never base64) and stores it in blob storage (category `profile-photos`).\n\n**Access & target resolution**\n- Any authenticated user may update **their own** photo (omit `employeeId`).\n- **HR** may update any employee **within their org hierarchy** by passing `employeeId`.\n- **Admin** may update any employee by passing `employeeId`.\n\nThe response `profilePhoto` is a signed, `<img>`-loadable media URL.",
					requestBody: {
						required: true,
						content: {
							"multipart/form-data": {
								schema: {
									type: "object",
									required: ["file"],
									properties: {
										file: { type: "string", format: "binary", description: "Image file (jpg/png/webp/gif, ≤ 5 MB)" },
										employeeId: { type: "string", description: "Target employee (HR/Admin only). Omit to update your own photo." }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Photo updated", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean", example: true }, message: { type: "string", example: "Profile photo updated" }, employee: { type: "object", properties: { _id: { type: "string" }, firstname: { type: "string" }, lastname: { type: "string" }, empCode: { type: "string" }, profilePhoto: { type: "string", description: "Signed media URL" } } } } } } } },
						400: { description: "No file / invalid image type or size" },
						403: { description: "Forbidden – target employee outside caller's scope" },
						404: { description: "Employee not found" }
					}
				}
			},
			"/api/v1/employee/leave-balances": {
				get: {
					tags: ["Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Get My Leave Balances",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/employee/update-employee": {
				patch: {
					tags: ["Employee - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Update Employee",
					description: "Updates an employee. Accepts **any subset** of the fields on `DetailedEmployee`, including all extended greytHR/Keka fields (salutation, middleName, displayName, personalEmail, alternateContactNumber, placeOfBirth, religion, casteCategory, motherName, marriageDate, physicallyChallenged/disabilityType/disabilityPercentage, internationalWorker, covidVaccination, voterIDNumber, nameAsPerAadhaar, nameAsPerPAN, accountType, paymentMode, workLocation, costCenter, businessUnit, dependents[]).\n\n`profilePhoto` may be sent inline (a data-URL is stored to blob storage automatically), but the preferred path is the dedicated **multipart** endpoint `POST /api/v1/employee/photo`. Nested objects (addresses, covidVaccination) and array fields (dependents, previousEmployment) are replaced wholesale.",
					requestBody: { content: { "application/json": { schema: { allOf: [ { type: "object", properties: { employeeId: { type: "string", description: "Target employee _id" } } }, { $ref: "#/components/schemas/DetailedEmployee" } ] } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/employee/leave-balances/reset": {
				delete: {
					tags: ["Employee - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Reset (Delete) Leave Balances",
					description: "Clears the `leaveBalance` array for one or all employees. Accessible by **HR-Admin** and **Admin** only.\n\n**Scenarios**\n- No params → resets all employees in caller's org\n- `organizationID` only → resets all employees in that org\n- `employeeID` only → resets that single employee\n- Both → resets that employee in the specified org",
					parameters: [
						{ in: "query", name: "organizationID", required: false, schema: { type: "string" }, description: "Target org ID (must be within your hierarchy). Omit to use all orgs in your hierarchy." },
						{ in: "query", name: "employeeID", required: false, schema: { type: "string" }, description: "Target a single employee. Must belong to the targeted org(s)." }
					],
					responses: {
						200: { description: "Leave balances reset successfully", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean", example: true }, message: { type: "string", example: "Leave balances reset successfully for 5 employee(s)" }, modifiedCount: { type: "integer", example: 5 } } } } } },
						403: { description: "Forbidden – org or employee not within caller's hierarchy" },
						404: { description: "Employee not found" }
					}
				}
			},

			/* ================= EMPLOYEE DOCUMENTS ================= */
			"/api/v1/employee-document/upload": {
				post: {
					tags: ["Employee Documents"],
					security: [{ bearerAuth: [] }],
					summary: "Upload Employee Document",
					description: "Uploads a KYC / statutory / education / experience document as **raw binary multipart**.\n\n- An **employee** may upload their **own** documents (omit `employeeId` — pinned to the caller).\n- **HR/Admin** may upload for any employee in their org hierarchy (pass `employeeId`).\n\nNewly uploaded documents start `verified: false`; verification is HR/Admin only.",
					requestBody: {
						required: true,
						content: {
							"multipart/form-data": {
								schema: {
									type: "object",
									required: ["file", "docType"],
									properties: {
										file: { type: "string", format: "binary", description: "The document file" },
										docType: { type: "string", enum: ["Aadhaar", "PAN", "Passport", "DrivingLicense", "VoterID", "BankProof", "PhotoID", "EducationalCertificate", "ExperienceLetter", "RelievingLetter", "PayslipPrev", "OfferLetter", "Form16Prev", "MedicalCertificate", "AddressProof", "Other"] },
										employeeId: { type: "string", description: "Target employee (HR/Admin only). Omit to upload your own." },
										title: { type: "string" },
										number: { type: "string", description: "e.g. Aadhaar / PAN number" },
										issueDate: { type: "string", format: "date" },
										expiryDate: { type: "string", format: "date" },
										notes: { type: "string" }
									}
								}
							}
						}
					},
					responses: {
						201: { description: "Uploaded", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean", example: true }, document: { $ref: "#/components/schemas/EmployeeDocument" } } } } } },
						400: { description: "Missing file / invalid docType" },
						403: { description: "Forbidden – employee outside caller's scope" }
					}
				}
			},
			"/api/v1/employee-document/my": {
				get: {
					tags: ["Employee Documents"],
					security: [{ bearerAuth: [] }],
					summary: "List My Documents",
					description: "Lists the **caller's own** documents (pinned to `req.EMid`; the employee-portal entry point).",
					responses: { 200: { description: "OK", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, documents: { type: "array", items: { $ref: "#/components/schemas/EmployeeDocument" } } } } } } } }
				}
			},
			"/api/v1/employee-document/employee/{employeeId}": {
				get: {
					tags: ["Employee Documents"],
					security: [{ bearerAuth: [] }],
					summary: "List an Employee's Documents",
					description: "Lists documents for a given employee. An employee may only read their own; HR/Admin may read any employee within their org hierarchy.",
					parameters: [{ in: "path", name: "employeeId", required: true, schema: { type: "string" } }],
					responses: {
						200: { description: "OK", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, documents: { type: "array", items: { $ref: "#/components/schemas/EmployeeDocument" } } } } } } },
						403: { description: "Forbidden – employee outside caller's scope" }
					}
				}
			},
			"/api/v1/employee-document/expiring": {
				get: {
					tags: ["Employee Documents"],
					security: [{ bearerAuth: [] }],
					summary: "List Expiring Documents (HR/Admin)",
					description: "Returns documents in the caller's org hierarchy whose `expiryDate` falls within the look-ahead window. Powers the Employee Master Report expiry alerts. **HR/Admin only.**",
					parameters: [{ in: "query", name: "days", required: false, schema: { type: "integer", default: 30 }, description: "Look-ahead window in days" }],
					responses: {
						200: { description: "OK", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, documents: { type: "array", items: { $ref: "#/components/schemas/EmployeeDocument" } } } } } } },
						403: { description: "Forbidden" }
					}
				}
			},
			"/api/v1/employee-document/{docId}/verify": {
				patch: {
					tags: ["Employee Documents"],
					security: [{ bearerAuth: [] }],
					summary: "Verify / Unverify a Document (HR/Admin)",
					description: "Marks a document verified (or reverts it). Records the actor's snapshot (name/role/time). **HR/Admin only.**",
					parameters: [{ in: "path", name: "docId", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { verified: { type: "boolean", default: true } } } } } },
					responses: {
						200: { description: "OK", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, document: { $ref: "#/components/schemas/EmployeeDocument" } } } } } },
						403: { description: "Forbidden" },
						404: { description: "Document not found" }
					}
				}
			},
			"/api/v1/employee-document/{docId}": {
				patch: {
					tags: ["Employee Documents"],
					security: [{ bearerAuth: [] }],
					summary: "Update Document Metadata (HR/Admin)",
					description: "Updates editable metadata (title, number, issue/expiry dates, notes). Does not replace the file. **HR/Admin only.**",
					parameters: [{ in: "path", name: "docId", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { title: { type: "string" }, number: { type: "string" }, issueDate: { type: "string", format: "date" }, expiryDate: { type: "string", format: "date" }, notes: { type: "string" } } } } } },
					responses: {
						200: { description: "OK", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, document: { $ref: "#/components/schemas/EmployeeDocument" } } } } } },
						403: { description: "Forbidden" },
						404: { description: "Document not found" }
					}
				},
				delete: {
					tags: ["Employee Documents"],
					security: [{ bearerAuth: [] }],
					summary: "Delete a Document (HR/Admin)",
					description: "Deletes the document record and its stored file. **HR/Admin only.**",
					parameters: [{ in: "path", name: "docId", required: true, schema: { type: "string" } }],
					responses: {
						200: { description: "Deleted", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean", example: true }, message: { type: "string" } } } } } },
						403: { description: "Forbidden" },
						404: { description: "Document not found" }
					}
				}
			},

			/* ================= LEAVE ROUTES ================= */
			"/api/v1/leave/create-leave": {
				post: {
					tags: ["Leave"],
					security: [{ bearerAuth: [] }],
					summary: "Create Leave Request",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/CreateLeavePayload" } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/leave/my-leaves": {
				get: {
					tags: ["Leave"],
					security: [{ bearerAuth: [] }],
					summary: "Get My Leaves",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/leave/all": {
				get: {
					tags: ["Leave - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Leaves",
					description: "Returns all leaves for the requester's organization + descendant orgs. Each record is populated with `employee` (firstname, lastname, department, empCode), `leaveType` (name, description, maxDays), `originalLeaveTypeID` (name, if a setoff was applied), and `organizationID` (name).",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/leave/HR-update-leave": {
				patch: {
					tags: ["Leave - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Update Leave Status (Approve/Reject) — HR/Admin",
					description: "Approve or reject a leave request. `remark` is **required** when `status` is `Rejected`, optional otherwise.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["leaveID", "UpdatedData"],
									properties: {
										leaveID: { type: "string", description: "ID of the leave request", example: "69aa8fb6a0682fb20372c09d" },
										UpdatedData: {
											type: "object",
											required: ["status"],
											properties: {
												status: { type: "string", enum: ["Approved", "Rejected", "Pending"], example: "Approved" },
												remark: { type: "string", description: "Required when status is Rejected, optional otherwise", example: "" }
											}
										}
									}
								}
							}
						}
					},
					responses: { 200: { description: "Leave status updated" }, 400: { description: "Remark required when rejecting" } }
				}
			},
			"/api/v1/leave/update-leave": {
				patch: {
					tags: ["Leave"],
					security: [{ bearerAuth: [] }],
					summary: "Update Leave Status (Approve/Reject) — HR, Admin or Manager",
					description: "Unified successor to `/leave/HR-update-leave` and `/leave/manager-update-leave` — same handler, one URL for every approving role. The token decides HR vs Admin vs Manager; a Manager may only act on a direct reportee's leave. `remark` is **required** when `status` is `Rejected`, optional otherwise. The two role-specific routes above remain available for existing integrations.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["leaveID", "UpdatedData"],
									properties: {
										leaveID: { type: "string", description: "ID of the leave request", example: "69aa8fb6a0682fb20372c09d" },
										UpdatedData: {
											type: "object",
											required: ["status"],
											properties: {
												status: { type: "string", enum: ["Approved", "Rejected", "Pending"], example: "Approved" },
												remark: { type: "string", description: "Required when status is Rejected, optional otherwise", example: "" }
											}
										}
									}
								}
							}
						}
					},
					responses: { 200: { description: "Leave status updated" }, 400: { description: "Remark required when rejecting" }, 403: { description: "Forbidden - not a direct reportee (Manager caller)" } }
				}
			},
			"/api/v1/leave/{leaveID}": {
				get: {
					tags: ["Leave - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Get Single Leave Details",
					parameters: [{ in: "path", name: "leaveID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/leave/employee-update-leave": {
				patch: {
					tags: ["Leave"],
					security: [{ bearerAuth: [] }],
					summary: "Employee Update Leave",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/CreateLeavePayload" } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/leave/delete-leave/{leaveID}": {
				delete: {
					tags: ["Leave"],
					security: [{ bearerAuth: [] }],
					summary: "Delete Leave Request",
					parameters: [{ in: "path", name: "leaveID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/leave/employee-balance": {
				get: {
					tags: ["Leave - Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Get My Leave Balance (Employee)",
					description: "Returns all active leave types with real-time calculated remaining balance for the logged-in employee based on the Token.",
					responses: {
						200: { description: "OK", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, data: { type: "array", items: { type: "object", properties: { name: { type: "string" }, maxDays: { type: "number" }, remaining: { type: "number" }, exhausted: { type: "boolean" } } } } } } } } }
					}
				}
			},
			"/api/v1/leave/employee-balance/{employeeId}": {
				get: {
					tags: ["Leave - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Get Enriched Leave Balance for Employee (HR/Admin)",
					description: "Returns all active leave types with real-time calculated remaining balance for a specific employee. Formula: `Remaining = Allocated - (Imported Taken + Approved System Requests)`. Employees can also send 'me' as the employeeId or omit it by calling the base route.",
					parameters: [{ in: "path", name: "employeeId", required: true, schema: { type: "string" }, description: "Employee ID or 'me'." }],
					responses: {
						200: { description: "OK", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, data: { type: "array", items: { type: "object", properties: { name: { type: "string" }, maxDays: { type: "number" }, remaining: { type: "number" }, exhausted: { type: "boolean" } } } } } } } } }
					}
				}
			},
			/* ================= REQUEST ROUTES ================= */
			"/api/v1/generate-request/create-request": {
				post: {
					tags: ["Request"],
					security: [{ bearerAuth: [] }],
					summary: "Create General Request",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/CreateRequestPayload" } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/generate-request/request-device-change": {
				post: {
					tags: ["Request"],
					summary: "Request Device Change (Public)",
					description: "Called from mobile login screen when employee logs in with a different device. Verifies credentials, then creates a 'Device Change Request' for HR/Manager/Admin approval. No auth token required.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["email", "password", "deviceId"],
									properties: {
										email: { type: "string", description: "Employee email or mobile number" },
										password: { type: "string", description: "Employee password (verified server-side)" },
										deviceId: { type: "string", description: "Unique device identifier" },
										deviceModel: { type: "string", description: "Device model (e.g. Samsung S24)" },
										deviceName: { type: "string", description: "Device name (e.g. John's Phone)" },
										osVersion: { type: "string", description: "OS version (e.g. Android 14)" }
									}
								},
								example: {
									email: "9876543210",
									password: "mypassword",
									deviceId: "abc123xyz",
									deviceModel: "Samsung S24",
									deviceName: "John's Phone",
									osVersion: "Android 14"
								}
							}
						}
					},
					responses: {
						200: {
							description: "Request created or already pending",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											isDeviceChangePending: { type: "boolean", description: "true if a request was already pending" },
											message: { type: "string" }
										}
									}
								}
							}
						},
						400: { description: "Missing required fields" },
						401: { description: "Invalid credentials" },
						404: { description: "Employee not found" },
						500: { description: "Internal Server Error" }
					}
				}
			},
			/* ================= COMP-OFF REQUEST ROUTES ================= */
			"/api/v1/comp-off-request": {
				get: {
					tags: ["Comp-Off Request"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Comp-Off Requests",
					responses: {
						200: {
							description: "List of requests",
							content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, data: { type: "array", items: { $ref: "#/components/schemas/CompOffRequest" } } } } } }
						}
					}
				},
				post: {
					tags: ["Comp-Off Request"],
					security: [{ bearerAuth: [] }],
					summary: "Create Comp-Off Request Manually",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeId", "workedDate", "dayType"],
									properties: {
										employeeId: { type: "string" },
										workedDate: { type: "string", format: "date" },
										dayType: { type: "string", enum: ["Weekly-Off", "Holiday"] },
										compOffDays: { type: "number", default: 1.0 },
										remark: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Created" } }
				}
			},
			"/api/v1/comp-off-request/update-status": {
				put: {
					tags: ["Comp-Off Request"],
					security: [{ bearerAuth: [] }],
					summary: "Approve or Reject Comp-Off Request",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["requestId", "status"],
									properties: {
										requestId: { type: "string" },
										status: { type: "string", enum: ["Approved", "Rejected"] },
										remark: { type: "string", description: "Mandatory for rejection" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Updated" } }
				}
			},
			"/api/v1/comp-off-request/process-expiry": {
				post: {
					tags: ["Comp-Off Request"],
					security: [{ bearerAuth: [] }],
					summary: "Process Comp-Off Expiry (HR/Admin)",
					description: "System identifies approved comp-off entries that have crossed their validity period and marks them as 'Lapsed'.",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/comp-off-request/my-requests": {
				get: {
					tags: ["Comp-Off Request"],
					security: [{ bearerAuth: [] }],
					summary: "Get My Comp-Off Requests (Employee/Manager)",
					description: "Returns all comp-off requests submitted by the authenticated employee.",
					responses: {
						200: {
							description: "List of own comp-off requests",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											data: { type: "array", items: { type: "object" } }
										}
									}
								}
							}
						}
					}
				}
			},
			"/api/v1/comp-off-request/employee-submit": {
				post: {
					tags: ["Comp-Off Request"],
					security: [{ bearerAuth: [] }],
					summary: "Employee Self-Submit Comp-Off Request",
					description: "Employee submits a comp-off request for a Holiday or Weekly-Off day they worked. If the org policy is 'Auto', the request is immediately approved and balance credited. If 'Approval', it goes to pending.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["workedDate", "dayType"],
									properties: {
										workedDate: { type: "string", format: "date", description: "The date on which the employee worked (ISO 8601)" },
										dayType: { type: "string", enum: ["Weekly-Off", "Holiday"], description: "Whether the worked day was a weekly off or a holiday" },
										remark: { type: "string", description: "Optional note from the employee" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Request submitted (or auto-approved)" },
						400: { description: "Validation error or duplicate request" }
					}
				}
			},
			"/api/v1/comp-off-request/cancel/{id}": {
				patch: {
					tags: ["Comp-Off Request"],
					security: [{ bearerAuth: [] }],
					summary: "Cancel Own Pending Comp-Off Request (Employee/Manager)",
					description: "Employee cancels their own Pending comp-off request. Only the request owner can cancel; already Approved/Rejected requests cannot be cancelled.",
					parameters: [
						{
							name: "id",
							in: "path",
							required: true,
							schema: { type: "string" },
							description: "MongoDB _id of the comp-off request"
						}
					],
					responses: {
						200: { description: "Request cancelled successfully" },
						400: { description: "Request is not in Pending status" },
						403: { description: "Unauthorized — not the owner of the request" },
						404: { description: "Request not found" }
					}
				}
			},

			/* ================= RESIGNATION & SEPARATION ================= */
			"/api/v1/resignation/submit": {
				post: {
					tags: ["Resignation"],
					security: [{ bearerAuth: [] }],
					summary: "Employee Submit Resignation",
					description: "Employee self-submits their resignation. Updates separationStatus to 'Resigned'.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["proposedLastDay", "reason"],
									properties: {
										proposedLastDay:   { type: "string", format: "date" },
										reason:            { type: "string", enum: ["Better Opportunity","Personal","Relocation","Higher Studies","Retirement","Termination","Absconding","Contract End","Other"] },
										reasonDetails:     { type: "string" },
										resignationLetter: { type: "string", description: "Letter text or file URL" },
										noticePeriodDays:  { type: "integer", default: 30 }
									}
								}
							}
						}
					},
					responses: { 201: { description: "Resignation submitted" }, 400: { description: "Active resignation already exists" } }
				}
			},
			"/api/v1/resignation/my": {
				get: {
					tags: ["Resignation"],
					security: [{ bearerAuth: [] }],
					summary: "Get My Resignation (Employee)",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/resignation/withdraw/{id}": {
				patch: {
					tags: ["Resignation"],
					security: [{ bearerAuth: [] }],
					summary: "Withdraw Resignation (Employee)",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Withdrawn" } }
				}
			},
			"/api/v1/resignation/all": {
				get: {
					tags: ["Resignation"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Resignations (HR/Admin)",
					parameters: [{ name: "status", in: "query", schema: { type: "string", enum: ["Submitted","Acknowledged","Accepted","Rejected","Withdrawn","Relieved"] } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/resignation/{id}": {
				get: {
					tags: ["Resignation"],
					security: [{ bearerAuth: [] }],
					summary: "Get Single Resignation (HR/Admin)",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/resignation/acknowledge/{id}": {
				patch: {
					tags: ["Resignation"],
					security: [{ bearerAuth: [] }],
					summary: "Acknowledge Resignation (HR/Admin)",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { hrRemarks: { type: "string" } } } } } },
					responses: { 200: { description: "Acknowledged" } }
				}
			},
			"/api/v1/resignation/accept/{id}": {
				patch: {
					tags: ["Resignation"],
					security: [{ bearerAuth: [] }],
					summary: "Accept Resignation — confirms LWD and creates exit checklist",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["confirmedLastDay"],
									properties: {
										confirmedLastDay:   { type: "string", format: "date" },
										noticePeriodWaived: { type: "boolean" },
										hrRemarks:          { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Accepted" } }
				}
			},
			"/api/v1/resignation/reject/{id}": {
				patch: {
					tags: ["Resignation"],
					security: [{ bearerAuth: [] }],
					summary: "Reject Resignation (HR/Admin)",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["hrRemarks"], properties: { hrRemarks: { type: "string" } } } } } },
					responses: { 200: { description: "Rejected" } }
				}
			},
			"/api/v1/resignation/relieve/{id}": {
				patch: {
					tags: ["Resignation"],
					security: [{ bearerAuth: [] }],
					summary: "Relieve Employee — sets status Inactive",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { exitInterviewDone: { type: "boolean" }, exitInterviewNotes: { type: "string" } } } } } },
					responses: { 200: { description: "Relieved" } }
				}
			},
			"/api/v1/resignation/exit-interview/{id}": {
				patch: {
					tags: ["Resignation"],
					security: [{ bearerAuth: [] }],
					summary: "Update Exit Interview",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { exitInterviewDone: { type: "boolean" }, exitInterviewNotes: { type: "string" } } } } } },
					responses: { 200: { description: "Updated" } }
				}
			},

			/* ================= EXIT CHECKLIST ================= */
			"/api/v1/exit-checklist/update-item/{checklistId}/{itemId}": {
				patch: {
					tags: ["Exit Checklist"],
					security: [{ bearerAuth: [] }],
					summary: "Update Checklist Item Status",
					parameters: [
						{ name: "checklistId", in: "path", required: true, schema: { type: "string" } },
						{ name: "itemId", in: "path", required: true, schema: { type: "string" } }
					],
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["status"], properties: { status: { type: "string", enum: ["Pending","Completed","NA"] }, remarks: { type: "string" } } } } } },
					responses: { 200: { description: "Updated" } }
				}
			},
			"/api/v1/exit-checklist/add-item/{checklistId}": {
				post: {
					tags: ["Exit Checklist"],
					security: [{ bearerAuth: [] }],
					summary: "Add Custom Checklist Item",
					parameters: [{ name: "checklistId", in: "path", required: true, schema: { type: "string" } }],
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["department","itemName"], properties: { department: { type: "string" }, itemName: { type: "string" } } } } } },
					responses: { 200: { description: "Item added" } }
				}
			},
			"/api/v1/exit-checklist/remove-item/{checklistId}/{itemId}": {
				delete: {
					tags: ["Exit Checklist"],
					security: [{ bearerAuth: [] }],
					summary: "Remove Checklist Item",
					parameters: [
						{ name: "checklistId", in: "path", required: true, schema: { type: "string" } },
						{ name: "itemId", in: "path", required: true, schema: { type: "string" } }
					],
					responses: { 200: { description: "Removed" } }
				}
			},

			/* ================= FULL & FINAL SETTLEMENT ================= */
			"/api/v1/full-final/calculate/{resignationId}": {
				post: {
					tags: ["Full & Final Settlement"],
					security: [{ bearerAuth: [] }],
					summary: "Auto-Calculate F&F Settlement",
					description: "Computes Last Month Salary, Leave Encashment, Gratuity (≥5 years), Notice Period Recovery/Payout, and Loan Recovery. Creates or updates Draft.",
					parameters: [{ name: "resignationId", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Calculated" } }
				}
			},
			"/api/v1/full-final/update/{id}": {
				patch: {
					tags: ["Full & Final Settlement"],
					security: [{ bearerAuth: [] }],
					summary: "Manually Update F&F Lines",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { earnings: { type: "array" }, deductions: { type: "array" }, remarks: { type: "string" }, paymentMode: { type: "string" } } } } } },
					responses: { 200: { description: "Updated" } }
				}
			},
			"/api/v1/full-final/submit/{id}": {
				patch: {
					tags: ["Full & Final Settlement"],
					security: [{ bearerAuth: [] }],
					summary: "Submit F&F for Approval",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Pending-Approval" } }
				}
			},
			"/api/v1/full-final/approve/{id}": {
				patch: {
					tags: ["Full & Final Settlement"],
					security: [{ bearerAuth: [] }],
					summary: "Approve F&F Settlement",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Approved" } }
				}
			},
			"/api/v1/full-final/mark-paid/{id}": {
				patch: {
					tags: ["Full & Final Settlement"],
					security: [{ bearerAuth: [] }],
					summary: "Mark F&F as Paid — sets employee to Settled",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { paymentDate: { type: "string", format: "date" }, paymentMode: { type: "string", enum: ["Bank Transfer","Cheque","Cash"] }, paymentReference: { type: "string" }, documents: { type: "object" } } } } } },
					responses: { 200: { description: "Paid" } }
				}
			},

			/* ================= DEPARTMENT & DESIGNATION ================= */
			"/api/v1/department/create-department": {
				post: {
					tags: ["Organization"],
					security: [{ bearerAuth: [] }],
					summary: "Create Department",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/CreateDepartmentPayload" } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/department/all": {
				get: {
					tags: ["Organization"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Departments",
					parameters: [
						{ in: "query", name: "orgId", schema: { type: "string" }, description: "Optional: Filter departments strictly by Organization ID" },
						{ in: "query", name: "type", schema: { type: "string", enum: ["system"] }, description: "Optional: Set to 'system' to get global default departments" }
					],
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											message: { type: "string" },
											data: {
												type: "array",
												items: { $ref: "#/components/schemas/DepartmentResponse" }
											},
											type: { type: "string" }
										}
									}
								}
							}
						}
					}
				}
			},
			"/api/v1/designation/create-designation": {
				post: {
					tags: ["Organization"],
					security: [{ bearerAuth: [] }],
					summary: "Create Designation",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/CreateDesignationPayload" } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/designation/all": {
				get: {
					tags: ["Organization"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Designations",
					responses: { 200: { description: "OK" } }
				}
			},

			/* ================= SALARY ROUTES ================= */
			"/api/v1/salary/create-salary": {
				post: {
					tags: ["Salary"],
					security: [{ bearerAuth: [] }],
					summary: "Create Salary Structure",
					requestBody: { content: { "application/json": { schema: { type: "object" } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/salary/all": {
				get: {
					tags: ["Salary"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Salary Structures",
					responses: { 200: { description: "OK" } }
				}
			},

			/* ================= SALARY CALCULATION ================= */
			"/api/v1/salary-calculation/calculate": {
				post: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Calculate Monthly Salary (Single)",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/CalculateSalaryPayload" } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/salary-calculation/bulk-calculate": {
				post: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Calculate Monthly Salary (Bulk)",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/BulkCalculateSalaryPayload" } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/salary-calculation/lock": {
				patch: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Lock salary calculation(s) — freezes them against recalculation/edits",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { calculationIDs: { type: "array", items: { type: "string" } }, month: { type: "integer" }, year: { type: "integer" }, organizationID: { type: "string" } }, description: "Provide calculationIDs OR month+year+organizationID" } } } },
					responses: { 200: { description: "Locked" }, 400: { description: "Provide calculationIDs or month + year + organizationID" } }
				}
			},
			"/api/v1/salary-calculation/unlock": {
				patch: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Unlock salary calculation(s) (Admin/HR-Admin only)",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { calculationIDs: { type: "array", items: { type: "string" } }, month: { type: "integer" }, year: { type: "integer" }, organizationID: { type: "string" } } } } } },
					responses: { 200: { description: "Unlocked" } }
				}
			},
			"/api/v1/salary-calculation/salary-slip-templates": {
				get: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "List published salary-slip document templates",
					responses: { 200: { description: "Template list" } }
				}
			},
			"/api/v1/salary-calculation/render-salary-slip-template": {
				post: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Render a salary slip using a specific document template",
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["employeeId", "month", "year", "templateId"], properties: { employeeId: { type: "string" }, month: { type: "integer" }, year: { type: "integer" }, templateId: { type: "string" } } } } } },
					responses: { 200: { description: "Rendered slip HTML" }, 400: { description: "employeeId, month, year, and templateId are required" }, 404: { description: "Employee not found" } }
				}
			},
			"/api/v1/salary-calculation/all": {
				get: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Salary Calculations (HR / Admin)",
					description: "Returns salary calculation records. Each record includes absentDays (sum of unpaidWeights), halfDayCount, presentDays, absentDates (full + partial absent), halfDayAbsentDates (subset of absentDates with unpaidWeight < 1.0), waivedDeductionDates, netPay, and more.",
					parameters: [
						{ in: "query", name: "month", required: false, schema: { type: "integer" }, description: "Filter by month (1-12)" },
						{ in: "query", name: "year", required: false, schema: { type: "integer" }, description: "Filter by year" },
						{ in: "query", name: "organizationID", required: false, schema: { type: "string" }, description: "Filter by org (Admin only)" }
					],
					responses: { 200: { description: "Array of salary calculation documents" } }
				}
			},
			"/api/v1/salary-calculation/download-slip/{employeeId}/{month}/{year}": {
				get: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Download Salary Slip PDF",
					parameters: [
						{ in: "path", name: "employeeId", required: true },
						{ in: "path", name: "month", required: true },
						{ in: "path", name: "year", required: true }
					],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/salary-calculation/bulk-job-status/{jobId}": {
				get: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Get Bulk Calculation Job Status",
					parameters: [{ in: "path", name: "jobId", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/salary-calculation/toggle-hold": {
				post: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Toggle Salary Hold Status (DEPRECATED — use /hold or /release)",
					description: "Legacy shim. Routes internally to /hold or /release based on body.isHold. New code should call the dedicated endpoints.",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { calculationID: { type: "string" }, isHold: { type: "boolean" }, holdReason: { type: "string" } } } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/salary-calculation/hold": {
				post: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Hold a salary (mandatory reason, audit-logged)",
					description: "Marks a single SalaryCalculation as on hold. Appends an entry to holdHistory with actor + timestamp + reason. Errors if already held. Roles: HR-Admin, HR-Manager, HR-HR, Admin.",
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["calculationID", "reason"], properties: { calculationID: { type: "string", description: "SalaryCalculation _id" }, reason: { type: "string", description: "Why the salary is being held (required for audit)" } } } } } },
					responses: {
						200: { description: "Salary held — returns updated calc" },
						400: { description: "Missing calculationID/reason OR salary already on hold" },
						403: { description: "Not authorized for this organization" },
						404: { description: "Salary Calculation not found" }
					}
				}
			},
			"/api/v1/salary-calculation/release": {
				post: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Release a held salary (mandatory reason, audit-logged)",
					description: "Clears the hold flag on a SalaryCalculation. Previous holdReason is preserved for audit. Appends a release entry to holdHistory. Errors if not currently held.",
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["calculationID", "reason"], properties: { calculationID: { type: "string" }, reason: { type: "string", description: "Why the hold is being released" } } } } } },
					responses: {
						200: { description: "Salary released — returns updated calc" },
						400: { description: "Missing fields OR salary is not on hold" },
						403: { description: "Not authorized" },
						404: { description: "Salary Calculation not found" }
					}
				}
			},
			"/api/v1/salary-calculation/bulk-hold": {
				post: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Hold many salaries in one shot (shared reason)",
					description: "Applies the same hold reason to multiple SalaryCalculation records — useful for KYC-pending cohorts or audit batches. Already-held rows are skipped in the response summary. All rows must be within the caller's org scope.",
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["calculationIDs", "reason"], properties: { calculationIDs: { type: "array", items: { type: "string" }, description: "Non-empty array of SalaryCalculation _id values" }, reason: { type: "string" } } } } } },
					responses: {
						200: { description: "Summary: { held, alreadyHeld }" },
						400: { description: "Invalid / empty calculationIDs or missing reason" },
						403: { description: "One or more calculations outside your org scope" }
					}
				}
			},
			"/api/v1/salary-calculation/salary-slip-data/{month}/{year}": {
				get: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Get Salary Slip Data for Preview",
					parameters: [{ in: "path", name: "month", required: true }, { in: "path", name: "year", required: true }],
					responses: { 200: { description: "OK" } }
				}
			},

			/* ================= SHIFT MANAGEMENT ================= */
			"/api/v1/shifts/": {
				get: { tags: ["Shifts"], security: [{ bearerAuth: [] }], summary: "Get All Shifts", responses: { 200: { description: "OK" } } },
				post: {
					tags: ["Shifts"],
					security: [{ bearerAuth: [] }],
					summary: "Create Shift",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/CreateShiftPayload" } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/employee-shifts/assign": {
				post: {
					tags: ["Shifts"],
					security: [{ bearerAuth: [] }],
					summary: "Assign Shift to Employee",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/AssignShiftPayload" } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/employee-shifts/current": {
				get: {
					tags: ["Shifts"],
					security: [{ bearerAuth: [] }],
					summary: "Get Current Shift",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/employee-shifts/history/{employeeID}": {
				get: {
					tags: ["Shifts"],
					security: [{ bearerAuth: [] }],
					summary: "Get Shift History",
					parameters: [{ in: "path", name: "employeeID", required: true }],
					responses: { 200: { description: "OK" } }
				}
			},

			/* ================= WORKING HOURS ================= */
			"/api/v1/working-hours/": {
				get: {
					tags: ["Working Hours"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Working Hours Configs",
					responses: {
						200: {
							description: "List of working hours configurations",
							content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/WorkingHoursConfig" } } } }
						}
					}
				},
				post: {
					tags: ["Working Hours"],
					security: [{ bearerAuth: [] }],
					summary: "Create Working Hours Config",
					requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/WorkingHoursPayload" } } } },
					responses: {
						201: { description: "Created", content: { "application/json": { schema: { $ref: "#/components/schemas/WorkingHoursConfig" } } } },
						400: { description: "Validation error" }
					}
				}
			},

			/* ================= NOTICES ================= */
			"/api/v1/notice/all": {
				get: {
					tags: ["Notice"],
					security: [{ bearerAuth: [] }],
					summary: "List notices (role-scoped)",
					description: "**Auth:** HR / Admin / Manager / Employee.\n\n**Behaviour by role:**\n- **Admin** — returns all notices. Optional `?organizationID=<id>` filters to that org + all descendant orgs.\n- **HR** — notices in HR's own organizationID + all descendant orgs.\n- **Manager / Employee** — notices that REACH them: ones they created (Manager) + Employee-Specific targeting them + Department-Specific targeting their department + Team-Specific targeting any team they're in + Organization-wide notices from their org **or any ancestor org** (parent broadcasts reach child-org employees).\n\nResponse `data` is grouped into 4 buckets by audience type.",
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" }, description: "(Admin only) Limit results to this org + descendants." }
					],
					responses: {
						200: {
							description: "Notices grouped by audience",
							content: { "application/json": { schema: {
								type: "object",
								properties: {
									success: { type: "boolean" },
									message: { type: "string" },
									data: {
										type: "object",
										properties: {
											organization_notices: { type: "array", items: { $ref: "#/components/schemas/Notice" } },
											department_notices:   { type: "array", items: { $ref: "#/components/schemas/Notice" } },
											designation_notices:  { type: "array", items: { $ref: "#/components/schemas/Notice" } },
											employee_notices:     { type: "array", items: { $ref: "#/components/schemas/Notice" } },
											team_notices:         { type: "array", items: { $ref: "#/components/schemas/Notice" } }
										}
									}
								}
							} } }
						}
					}
				}
			},
			"/api/v1/notice/create-notice": {
				post: {
					tags: ["Notice"],
					security: [{ bearerAuth: [] }],
					summary: "Create a notice (HR / Admin / Manager)",
					description: "**Audience types:**\n- `Organization` — targets the chosen `organizationID` + all descendant orgs (resolved at read-time).\n- `Department-Specific` — provide `departments: [departmentID, ...]`.\n- `Employee-Specific` — provide `employees: [employeeID, ...]`.\n- `Team-Specific` — provide `teams: [teamID, ...]`.\n\n**Role rules:**\n- **Admin** — must supply `organizationID` in body. Targets may be from that org or any descendant org (cross-org allowed within tree).\n- **HR** — `organizationID` auto-set to HR's own org. Targets must be in HR's org or any descendant.\n- **Manager** — can ONLY use audience `Employee-Specific` (must be employees they manage via `reportingManagerIDs` or Team-entity membership) OR `Team-Specific` (must be teams where they are `manager` or `teamLead`). All other audiences return 403.\n\nServer validates every target (`departments`/`employees`/`teams`) actually belongs to the target org's tree — rejects cross-tenant injection with 403.",
					requestBody: {
						required: true,
						content: { "application/json": { schema: {
							type: "object",
							required: ["title", "content", "audience"],
							properties: {
								title:          { type: "string", description: "Notice title (trimmed)" },
								content:        { type: "string", description: "Notice body (trimmed)" },
								audience:       { type: "string", enum: ["Organization", "Department-Specific", "Employee-Specific", "Team-Specific"] },
								organizationID: { type: "string", description: "Admin only — required. HR/Manager: ignored (auto-set from token)." },
								departments:    { type: "array", items: { type: "string" }, description: "Required when audience = Department-Specific" },
								employees:      { type: "array", items: { type: "string" }, description: "Required when audience = Employee-Specific" },
								teams:          { type: "array", items: { type: "string" }, description: "Required when audience = Team-Specific" }
							}
						} } }
					},
					responses: {
						200: { description: "Notice created", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, message: { type: "string" }, data: { $ref: "#/components/schemas/Notice" } } } } } },
						400: { description: "Missing required field for the chosen audience" },
						403: { description: "Cross-org target injection / Manager scope violation" },
						404: { description: "Selected dept/employee/team not found" }
					}
				}
			},

			/* ================= HOLIDAY ROUTES ================= */
			"/api/v1/holiday/all": {
				get: { tags: ["Holiday"], security: [{ bearerAuth: [] }], summary: "Get All Holidays", parameters: [{ in: "query", name: "organizationID", schema: { type: "string" }, description: "Filter holidays by organization ID. If omitted, returns holidays for all organizations." }, { in: "query", name: "year", schema: { type: "integer" } }, { in: "query", name: "month", schema: { type: "integer" } }], responses: { 200: { description: "OK" } } }
			},
			"/api/v1/holiday/create": {
				post: {
					tags: ["Holiday"],
					security: [{ bearerAuth: [] }],
					summary: "Create Holiday",
					requestBody: { content: { "application/json": { schema: { type: "object", required: ["name", "date"], properties: { name: { type: "string" }, date: { type: "string", format: "date" }, organizationID: { type: "string" } } } } } },
					responses: { 200: { description: "OK" } }
				}
			},

			/* ================= ADMIN ROUTES ================= */

			/* ================= MANAGER ROUTES ================= */
			"/api/v1/manager/get-my-team": {
				get: {
					tags: ["Manager"],
					security: [{ bearerAuth: [] }],
					summary: "Get My Team",
					description: "Returns all employees directly reporting to the Manager. Role=Manager required.",
					responses: {
						200: { description: "List of team members" },
						403: { description: "Forbidden - Manager role required" }
					}
				}
			},
			"/api/v1/manager/get-manager-stats": {
				get: {
					tags: ["Manager"],
					security: [{ bearerAuth: [] }],
					summary: "Get Manager Dashboard Stats",
					description: "Team summary: total, present today, on leave, etc.",
					responses: { 200: { description: "Manager stats" } }
				}
			},

			/* ===== MANAGER - LEAVE MANAGEMENT ===== */
			"/api/v1/leave/team-leaves": {
				get: {
					tags: ["Manager"],
					security: [{ bearerAuth: [] }],
					summary: "Get Team Leaves",
					description: "Manager views all leave requests from their direct reportees.",
					parameters: [
						{ in: "query", name: "status", schema: { type: "string", enum: ["Pending", "Approved", "Rejected"] } },
						{ in: "query", name: "startDate", schema: { type: "string", format: "date" } },
						{ in: "query", name: "endDate", schema: { type: "string", format: "date" } }
					],
					responses: { 200: { description: "Team leave list" }, 403: { description: "Forbidden" } }
				}
			},
			"/api/v1/leave/manager-update-leave": {
				patch: {
					tags: ["Manager"],
					security: [{ bearerAuth: [] }],
					summary: "Manager Approve/Reject Team Leave",
					description: "Manager approves or rejects a leave request from a direct reportee. `remark` is **required** when `status` is `Rejected`, optional otherwise.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["leaveID", "UpdatedData"],
									properties: {
										leaveID: { type: "string", description: "ID of the leave request to update", example: "69aa8fb6a0682fb20372c09d" },
										UpdatedData: {
											type: "object",
											required: ["status"],
											properties: {
												status: { type: "string", enum: ["Approved", "Rejected", "Pending"], example: "Approved" },
												remark: { type: "string", description: "Required when status is Rejected, optional otherwise", example: "" }
											}
										}
									}
								}
							}
						}
					},
					responses: { 200: { description: "Leave status updated" }, 400: { description: "Remark required when rejecting" }, 403: { description: "Forbidden - not a direct reportee" } }
				}
			},

			/* ===== MANAGER - REQUEST MANAGEMENT ===== */
			"/api/v1/generate-request/team-requests": {
				get: {
					tags: ["Manager"],
					security: [{ bearerAuth: [] }],
					summary: "Get Team Requests",
					description: "Manager views all requests submitted by their direct reportees.",
					responses: { 200: { description: "Team requests list" }, 403: { description: "Forbidden" } }
				}
			},
			"/api/v1/generate-request/manager-update-request": {
				patch: {
					tags: ["Manager"],
					security: [{ bearerAuth: [] }],
					summary: "Manager Update Request Status",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["requestID", "status"],
									properties: {
										requestID: { type: "string" },
										status: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Request updated" }, 403: { description: "Forbidden" } }
				}
			},
			"/api/v1/generate-request/update-request-content": {
				patch: {
					tags: ["Request"],
					security: [{ bearerAuth: [] }],
					summary: "Update Request Content (Employee)",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["requestID"],
									properties: {
										requestID: { type: "string" },
										requestconent: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Updated" } }
				}
			},
			"/api/v1/generate-request/delete-request/{requestID}": {
				delete: {
					tags: ["Request - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Delete Request (HR/Admin)",
					description: "Deletes a device request and reverses any device mutation on the employee. Scoped to org hierarchy.",
					parameters: [{ in: "path", name: "requestID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" }, 404: { description: "Not found" } }
				}
			},
			"/api/v1/generate-request/manager-delete-request/{requestID}": {
				delete: {
					tags: ["Manager"],
					security: [{ bearerAuth: [] }],
					summary: "Delete Team Request (Manager)",
					description: "Manager deletes a device request belonging to one of their direct reportees or team members. Reverses device mutation on the employee. Requires `DEVICE_REQUEST_DELETE` permission.",
					parameters: [{ in: "path", name: "requestID", required: true, schema: { type: "string" } }],
					responses: {
						200: { description: "Request deleted successfully" },
						403: { description: "Forbidden — Manager role required" },
						404: { description: "Request not found or not in your team" }
					}
				}
			},

			/* ================= EMPLOYEE ADDITIONAL ROUTES ================= */
			"/api/v1/employee/by-HR/{employeeId}": {
				get: {
					tags: ["Employee - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Get Employee by HR/Admin",
					description: "HR or Admin fetches the full profile of a specific employee by ID.",
					parameters: [{ in: "path", name: "employeeId", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Employee profile" } }
				}
			},
			"/api/v1/employee/reset-password": {
				post: {
					tags: ["Employee - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Reset Employee Password (HR/Admin)",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeID", "newPassword"],
									properties: {
										employeeID: { type: "string" },
										newPassword: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Password reset successful" } }
				}
			},

			/* ================= VISIT SCHEDULE ROUTES ================= */
			"/api/v1/visit-schedule/my-visits": {
				get: {
					tags: ["Visit Schedule"],
					security: [{ bearerAuth: [] }],
					summary: "Get My Visit Schedules",
					description: "An authenticated employee (or Manager) views their own assigned visits.",
					parameters: [
						{ in: "query", name: "startDate", schema: { type: "string", format: "date" } },
						{ in: "query", name: "endDate", schema: { type: "string", format: "date" } }
					],
					responses: { 200: { description: "Visit list" } }
				}
			},
			"/api/v1/visit-schedule/employee/{employeeID}": {
				get: {
					tags: ["Visit Schedule"],
					security: [{ bearerAuth: [] }],
					summary: "Get Visit Schedules for a Specific Employee",
					description: "HR, Admin, or Manager views visits for a given employee.",
					parameters: [
						{ in: "path", name: "employeeID", required: true, schema: { type: "string" } },
						{ in: "query", name: "startDate", schema: { type: "string", format: "date" } },
						{ in: "query", name: "endDate", schema: { type: "string", format: "date" } }
					],
					responses: { 200: { description: "Employee visit list" } }
				}
			},
			"/api/v1/visit-schedule/update/{id}": {
				put: {
					tags: ["Visit Schedule"],
					security: [{ bearerAuth: [] }],
					summary: "Update Visit (Reschedule or Cancel)",
					description: "Manager reschedules / cancels a visit. **Note:** For employee check-in/check-out, use the dedicated `/check-in` and `/check-out` endpoints below — they handle visitConfig validation, auto-flagging, and duration computation.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										scheduledDate: { type: "string", format: "date-time" },
										priority: { type: "string", enum: ["High", "Medium", "Low"] },
										status: { type: "string", enum: ["Scheduled", "Cancelled"] },
										visitNotes: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Visit updated" }, 403: { description: "Not your team member" } }
				}
			},

			"/api/v1/visit-schedule/bulk-import": {
				post: {
					tags: ["Visit Tracking - Schedules"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk-import historical visit records (VISIT_SCHEDULE_MANAGE)",
					description: "For historical field-visit data from a client's previous system (already reshaped client-side — either a hand-filled DigitalBrandAI template, or a raw greytHR 'EmployeeSwipeDetails' export auto-detected and paired into visits by the Bulk Import dialog itself; employeeID is pre-resolved either way, not a raw code). Every created record gets source:'Imported', status:'Completed', verificationStatus:'Verified' (auto-approved — historical data shouldn't clutter the live approval queue). Not all-or-none at the HTTP layer: each row is validated independently and per-row outcomes are returned in data.perRow, mirroring POST /incentive/bulk's contract. The dialog itself is not all-or-none either — rows that don't resolve client-side (unknown employee, bad dates) are reported as skipped, not blocking the rest of a large historical file, and large files are chunked into 1000-row calls before ever reaching this endpoint.",
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["rows"], properties: {
						rows: { type: "array", maxItems: 2000, items: { type: "object", required: ["employeeID", "clientName", "checkInDateTime"], properties: {
							employeeID: { type: "string", description: "Already resolved client-side against the requester's own employee list." },
							clientName: { type: "string" },
							checkInDateTime: { type: "string", format: "date-time" },
							checkOutDateTime: { type: "string", format: "date-time", nullable: true, description: "Omit for a check-in-only historical record (no known checkout time)." },
							remark: { type: "string" },
							outcome: { type: "string" }
						} } }
					} } } } },
					responses: {
						201: { description: "Summary: { created, failed, perRow[] }" },
						400: { description: "rows missing/empty, or over the 2000-row-per-request cap (the dialog itself chunks below this automatically)" }
					}
				}
			},

			/* ---- Visit Tracker — employee check-in / check-out at client site ---- */
			"/api/v1/visit-schedule/{id}/check-in": {
				post: {
					tags: ["Visit Tracking - Schedules"],
					security: [{ bearerAuth: [] }],
					summary: "Check In to a Visit (Employee)",
					description: "Employee taps 'Start Visit' (typically triggered by a geofence-enter push). Only used for manager-Scheduled visits (requires the visit to already have a clientLocationID — ad-hoc visits are started instead via POST /visit-schedule/report with mode:'start'). The backend:\n- Validates the requester is the visit's assigned employee\n- Validates against `clientLocation.visitConfig` (photo/notes/outcome required-ness)\n- Computes distance from zone center (Haversine); auto-flags if out of zone but does NOT block\n- Sets `status = 'Visit-Started'`, populates `checkIn` subdoc (including `checkIn.device`, resolved server-side from the employee's own registered device — never sent by the client)",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "VisitSchedule ID" }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["lat", "lng"],
									properties: {
										lat: { type: "number", example: 28.4595 },
										lng: { type: "number", example: 77.0266 },
										photoURL: { type: "string", description: "Required only if zone visitConfig.photoRequired === 'mandatory'" },
										notes: { type: "string", description: "Required only if zone visitConfig.notesRequired === 'mandatory'" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Checked in", content: { "application/json": { schema: { $ref: "#/components/schemas/VisitSchedule" } } } },
						400: { description: "Missing lat/lng, mandatory field missing per visitConfig, or visit already started" },
						403: { description: "Not the assigned employee for this visit" },
						404: { description: "Visit not found" }
					}
				}
			},
			"/api/v1/visit-schedule/{id}/check-out": {
				post: {
					tags: ["Visit Tracking - Schedules"],
					security: [{ bearerAuth: [] }],
					summary: "Check Out of a Visit (Employee)",
					description: "Employee taps 'End Visit'. Closes both a manager-Scheduled visit AND an ad-hoc visit started via POST /visit-schedule/report with mode:'start' — the latter has no clientLocationID, so the geofence/distance calc and visitConfig-driven required-ness are simply skipped (nothing is mandatory) when there's no zone to measure against. The backend:\n- Computes `durationMinutes` = now − checkIn.time\n- Applies `visitConfig.minDurationMinutes` when a zone exists — visits shorter than this are auto-flagged (NOT blocked)\n- Computes check-out distance from zone when one exists; flags if out of zone\n- Sets `status = 'Completed'` and `verificationStatus = 'Auto-Verified'` (no flags) or `'Pending-Manual'` (any flag)\n- Populates `checkOut.device` server-side from the employee's own registered device (never sent by the client)",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "VisitSchedule ID" }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["lat", "lng"],
									properties: {
										lat: { type: "number" },
										lng: { type: "number" },
										photoURL: { type: "string" },
										notes: { type: "string" },
										outcome: { type: "string", description: "Free-text or one of clientLocation.visitConfig.outcomeOptions" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Checked out", content: { "application/json": { schema: { $ref: "#/components/schemas/VisitSchedule" } } } },
						400: { description: "Missing lat/lng, mandatory field missing per visitConfig, or visit not started" },
						403: { description: "Not the assigned employee for this visit" },
						404: { description: "Visit not found" }
					}
				}
			},
			"/api/v1/visit-schedule/reports": {
				get: {
					tags: ["Visit Schedule"],
					security: [{ bearerAuth: [] }],
					summary: "Visit Reports (Manager / HR / Admin)",
					description: "List visits scoped to the requester:\n- **Admin** → all visits\n- **HR** → visits in their org tree (descendants included)\n- **Manager** → visits for primary or matrix reports only\n\nDefaults to last 30 days when no date range supplied. Populates `employeeID`, `clientLocationID` (incl. visitConfig), and `assignedBy`.",
					parameters: [
						{ in: "query", name: "startDate", schema: { type: "string", format: "date" }, description: "Range start (inclusive). Filters on scheduledDate." },
						{ in: "query", name: "endDate", schema: { type: "string", format: "date" }, description: "Range end (inclusive)." },
						{ in: "query", name: "status", schema: { type: "string", enum: ["All", "Auto-Verified", "Pending-Manual", "Verified", "Flagged", "Rejected"] }, description: "Filter by verificationStatus. 'All' = no filter." }
					],
					responses: {
						200: { description: "Array of populated VisitSchedule docs sorted by scheduledDate desc, then checkIn.time desc" },
						403: { description: "Not authorized" }
					}
				}
			},
			"/api/v1/visit-schedule/{id}/verify": {
				patch: {
					tags: ["Visit Tracking - Schedules"],
					security: [{ bearerAuth: [] }],
					summary: "Verify or Reject a Visit (Manager / HR / Admin)",
					description: "Manager overrides `verificationStatus` after manual review. Stamps `verifiedBy`, `verifiedAt`, `verifierComment` on the visit. Rejects with 400 if the visit's `status` is still `'Visit-Started'` (an ad-hoc visit — see POST /visit-schedule/report mode:'start' — not yet ended) — there's nothing to review until the employee closes it out via check-out.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["verificationStatus"],
									properties: {
										verificationStatus: { type: "string", enum: ["Verified", "Rejected"] },
										comment: { type: "string" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Visit verified/rejected", content: { "application/json": { schema: { $ref: "#/components/schemas/VisitSchedule" } } } },
						400: { description: "verificationStatus missing or invalid, or visit is still Visit-Started (in progress)" },
						403: { description: "Manager doesn't own this team member" },
						404: { description: "Visit not found" }
					}
				}
			},

			/* ================= HR AUTH ROUTES (all existing) ================= */
			"/api/auth/HR/check-login": {
				get: { tags: ["Auth - HR"], security: [{ bearerAuth: [] }], summary: "Check HR Session", responses: { 200: { description: "Session valid" }, 401: { description: "Unauthorized" } } }
			},
			"/api/auth/HR/logout": {
				post: { tags: ["Auth - HR"], security: [{ bearerAuth: [] }], summary: "HR Logout", responses: { 200: { description: "Logged out" } } }
			},
			"/api/auth/HR/verify-email": {
				post: { tags: ["Auth - HR"], security: [{ bearerAuth: [] }], summary: "Verify HR Email", requestBody: { content: { "application/json": { schema: { type: "object", properties: { otp: { type: "string" } } } } } }, responses: { 200: { description: "Email verified" } } }
			},
			"/api/auth/HR/resend-verify-email": {
				post: { tags: ["Auth - HR"], security: [{ bearerAuth: [] }], summary: "Resend HR Verification Email", responses: { 200: { description: "Email sent" } } }
			},
			"/api/auth/HR/check-verify-email": {
				get: { tags: ["Auth - HR"], security: [{ bearerAuth: [] }], summary: "Check HR Email Verification Status", responses: { 200: { description: "Verification status" } } }
			},
			"/api/auth/HR/forgot-password": {
				post: { tags: ["Auth - HR"], summary: "HR Forgot Password", requestBody: { content: { "application/json": { schema: { type: "object", required: ["email"], properties: { email: { type: "string" } } } } } }, responses: { 200: { description: "Reset email sent" } } }
			},
			"/api/auth/HR/reset-password/{token}": {
				post: { tags: ["Auth - HR"], summary: "HR Reset Password", parameters: [{ in: "path", name: "token", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: { type: "object", required: ["password"], properties: { password: { type: "string" } } } } } }, responses: { 200: { description: "Password reset" } } }
			},
			"/api/auth/admin/check-login": {
				get: { tags: ["Auth - Admin"], security: [{ bearerAuth: [] }], summary: "Check Admin Session", responses: { 200: { description: "Session valid" } } }
			},
			"/api/auth/admin/logout": {
				post: { tags: ["Auth - Admin"], security: [{ bearerAuth: [] }], summary: "Admin Logout", responses: { 200: { description: "Logged out" } } }
			},
			"/api/auth/employee/logout": {
				post: { tags: ["Auth - Employee"], security: [{ bearerAuth: [] }], summary: "Employee Logout", responses: { 200: { description: "Logged out" } } }
			},
			"/api/auth/employee/signup": {
				post: { tags: ["Auth - Employee"], summary: "Employee Signup", requestBody: { content: { "application/json": { schema: { type: "object", required: ["email","password"], properties: { email: { type: "string" }, password: { type: "string" } } } } } }, responses: { 201: { description: "Account created" } } }
			},
			"/api/auth/employee/verify-email": {
				post: { tags: ["Auth - Employee"], security: [{ bearerAuth: [] }], summary: "Verify Employee Email (OTP)", requestBody: { content: { "application/json": { schema: { type: "object", properties: { otp: { type: "string" } } } } } }, responses: { 200: { description: "Email verified" } } }
			},
			"/api/auth/employee/resend-verify-email": {
				post: { tags: ["Auth - Employee"], security: [{ bearerAuth: [] }], summary: "Resend Employee Verification Email", responses: { 200: { description: "Email sent" } } }
			},
			"/api/auth/employee/check-verify-email": {
				get: { tags: ["Auth - Employee"], security: [{ bearerAuth: [] }], summary: "Check Employee Email Verification Status", responses: { 200: { description: "Verification status" } } }
			},
			"/api/auth/employee/check-login": {
				get: { tags: ["Auth - Employee"], security: [{ bearerAuth: [] }], summary: "Check Employee Session (validates token + returns current employee)", responses: { 200: { description: "Session valid" }, 401: { description: "Invalid/expired token" } } }
			},

			/* ================= LEAVE TYPE ROUTES ================= */
			"/api/v1/leavetype/all": {
				get: { tags: ["Leave Types"], security: [{ bearerAuth: [] }], summary: "Get All Leave Types (HR/Admin)", description: "Returns all leave types visible to the requester (their org + ancestor orgs plus system defaults). Each record is populated with `createdBy` (firstname, lastname, email, role) and `organizationID` (name). Query param `?type=system` returns only system defaults.", parameters: [{ in: "query", name: "type", schema: { type: "string", enum: ["system"] } }], responses: { 200: { description: "Leave types list" } } }
			},
			"/api/v1/leavetype/active": {
				get: { tags: ["Leave Types"], security: [{ bearerAuth: [] }], summary: "Get Active Leave Types (Employee)", description: "Returns only active leave types visible to the employee based on their gender/marital status.", responses: { 200: { description: "Active leave types" } } }
			},
			"/api/v1/leavetype/create-leavetype": {
				post: {
					tags: ["Leave Types"], security: [{ bearerAuth: [] }], summary: "Create Leave Type (HR/Admin)",
					requestBody: { content: { "application/json": { schema: { type: "object", required: ["name", "maxDays"], properties: {
						name: { type: "string" },
						description: { type: "string" },
						maxDays: { type: "integer" },
						isPaid: { type: "boolean" },
						carryForward: { type: "boolean" },
						maxCarryForward: { type: "integer", default: 0, description: "0 = unlimited" },
						carryForwardPeriod: { type: "string", example: "April-March" },
						isHalfDay: { type: "boolean" },
						leaveFor: { type: "string", enum: ["Male", "Female", "Other", "All"] },
						color: { type: "string", example: "#FF0000" },
						allocationMode: { type: "string", enum: ["lump-sum", "pro-rata", "accrual"], default: "lump-sum" },
						accrualFrequency: { type: "string", enum: ["monthly", "quarterly"], default: "monthly" },
						encashmentEnabled: { type: "boolean", default: false },
						maxEncashableDays: { type: "integer", default: 0, description: "0 = unlimited encashment" }
					} } } } },
					responses: { 200: { description: "Leave type created" } }
				}
			},
			"/api/v1/leavetype/update-leavetype": {
				patch: {
					tags: ["Leave Types"], security: [{ bearerAuth: [] }], summary: "Update Leave Type (HR/Admin)",
					description: "Updates an org-owned leave type. If the target is a system-default and the requester is not Admin, a new org-specific override is created instead.",
					requestBody: { content: { "application/json": { schema: { type: "object", required: ["leaveTypeID"], properties: {
						leaveTypeID: { type: "string" },
						UpdatedLeaveType: { type: "object", properties: {
							name: { type: "string" },
							maxDays: { type: "integer" },
							isPaid: { type: "boolean" },
							isActive: { type: "boolean" },
							carryForward: { type: "boolean" },
							maxCarryForward: { type: "integer" },
							carryForwardPeriod: { type: "string" },
							allocationMode: { type: "string", enum: ["lump-sum", "pro-rata", "accrual"] },
							accrualFrequency: { type: "string", enum: ["monthly", "quarterly"] },
							encashmentEnabled: { type: "boolean" },
							maxEncashableDays: { type: "integer" }
						} }
					} } } } },
					responses: { 200: { description: "Updated or override created" }, 404: { description: "Leave type not found" } }
				}
			},
			"/api/v1/leavetype/delete-leavetype": {
				delete: { tags: ["Leave Types"], security: [{ bearerAuth: [] }], summary: "Delete Leave Type (HR/Admin)", requestBody: { content: { "application/json": { schema: { type: "object", required: ["leaveTypeID"], properties: { leaveTypeID: { type: "string" } } } } } }, responses: { 200: { description: "Deleted" } } }
			},
			"/api/v1/leavetype/{leaveTypeID}": {
				get: { tags: ["Leave Types"], security: [{ bearerAuth: [] }], summary: "Get Single Leave Type (HR/Admin)", parameters: [{ in: "path", name: "leaveTypeID", required: true, schema: { type: "string" } }], responses: { 200: { description: "Leave type details" } } }
			},

			/* ================= SALARY SET ROUTES ================= */
			"/api/v1/salary-set/all": {
				get: { tags: ["Salary Sets"], security: [{ bearerAuth: [] }], summary: "Get All Salary Sets (HR/Admin)", parameters: [{ in: "query", name: "type", schema: { type: "string", enum: ["system"] }, description: "Pass 'system' to get system-default sets" }], responses: { 200: { description: "Salary sets list" } } }
			},
			"/api/v1/salary-set/active": {
				get: { tags: ["Salary Sets"], security: [{ bearerAuth: [] }], summary: "Get Active Salary Sets (HR/Admin)", responses: { 200: { description: "Active salary sets" } } }
			},
			"/api/v1/salary-set/create": {
				post: {
					tags: ["Salary Sets"], security: [{ bearerAuth: [] }], summary: "Create Salary Set (HR/Admin)",
					requestBody: { content: { "application/json": { schema: { type: "object", required: ["name", "type", "calcType"], properties: { name: { type: "string" }, type: { type: "string", enum: ["Earning", "Deduction"] }, calcType: { type: "string", enum: ["Fixed", "Percentage"] }, defaultValue: { type: "number" }, description: { type: "string" } } } } } },
					responses: { 200: { description: "Salary set created" } }
				}
			},
			"/api/v1/salary-set/update": {
				patch: {
					tags: ["Salary Sets"], security: [{ bearerAuth: [] }], summary: "Update Salary Set (HR/Admin)",
					requestBody: { content: { "application/json": { schema: { type: "object", required: ["id"], properties: { id: { type: "string" }, name: { type: "string" }, type: { type: "string" }, calcType: { type: "string" }, defaultValue: { type: "number" } } } } } },
					responses: { 200: { description: "Updated" } }
				}
			},
			"/api/v1/salary-set/delete/{id}": {
				delete: { tags: ["Salary Sets"], security: [{ bearerAuth: [] }], summary: "Delete Salary Set (HR/Admin)", parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], responses: { 200: { description: "Deleted" } } }
			},

			/* ================= HR PROFILE ROUTES ================= */
			"/api/v1/HR/all": {
				get: { tags: ["HR Profiles"], security: [{ bearerAuth: [] }], summary: "Get All HR Profiles", responses: { 200: { description: "HR profiles list" } } }
			},
			"/api/v1/HR/{HRID}": {
				get: { tags: ["HR Profiles"], security: [{ bearerAuth: [] }], summary: "Get Single HR Profile", parameters: [{ in: "path", name: "HRID", required: true, schema: { type: "string" } }], responses: { 200: { description: "HR profile" } } }
			},
			"/api/v1/HR/update-HR": {
				patch: {
					tags: ["HR Profiles"], security: [{ bearerAuth: [] }], summary: "Update HR Profile",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { HRID: { type: "string" }, firstname: { type: "string" }, lastname: { type: "string" }, email: { type: "string" } } } } } },
					responses: { 200: { description: "Updated" } }
				}
			},
			"/api/v1/HR/delete-HR/{HRID}": {
				delete: { tags: ["HR Profiles"], security: [{ bearerAuth: [] }], summary: "Delete HR Profile", parameters: [{ in: "path", name: "HRID", required: true, schema: { type: "string" } }], responses: { 200: { description: "Deleted" } } }
			},

			/* ================= CLIENT LOCATION ROUTES ================= */
			"/api/v1/client-location/create": {
				post: {
					tags: ["Client Locations"],
					security: [{ bearerAuth: [] }],
					summary: "Create Client Location (HR/Admin)",
					description: "Defines a new client site with a geofence. Visit Tracking must be enabled in organization features config.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["name", "address", "location"],
									properties: {
										name: { type: "string", example: "Tech Park A" },
										address: { type: "string", example: "Plot 12, Sector 44, Gurgaon" },
										location: {
											type: "object",
											description: "Geographic coordinates as strings",
											properties: {
												lat: { type: "string", example: "28.4595" },
												lng: { type: "string", example: "77.0266" }
											}
										},
										radiusMeters: { type: "number", default: 200, description: "Geofence radius in meters" },
										contactPerson: { type: "string", example: "John Manager" },
										contactNumber: { type: "string", example: "9988776655" }
									}
								}
							}
						}
					},
					responses: {
						201: { description: "Created Successfully" },
						400: { description: "Missing required fields" },
						403: { description: "Visit Tracking feature not enabled" }
					}
				}
			},
			"/api/v1/client-location/get": {
				get: {
					tags: ["Client Locations"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Client Locations (HR/Admin)",
					description: "Returns full details of all active client locations within the organization.",
					responses: {
						200: { description: "Success", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, data: { type: "array", items: { type: "object" } } } } } } }
					}
				}
			},
			"/api/v1/client-location/list": {
				get: {
					tags: ["Client Locations"],
					security: [{ bearerAuth: [] }],
					summary: "List Client Locations (Employee/Dropdowns)",
					description: "Lightweight list of client locations for dropdown use in check-in forms. Accessible to all authenticated users. Unpaginated by design (org zone lists are typically small) — the client is expected to filter locally, or pass `search` to narrow server-side instead.",
					parameters: [
						{ in: "query", name: "search", schema: { type: "string" }, description: "Optional — case-insensitive match against zone name OR address." }
					],
					responses: {
						200: { description: "Success", content: { "application/json": { schema: { type: "array", items: { type: "object" } } } } }
					}
				}
			},
			"/api/v1/client-location/update/{id}": {
				put: {
					tags: ["Client Locations"],
					security: [{ bearerAuth: [] }],
					summary: "Update Client Location (HR/Admin)",
					description: "Updates details of an existing client location. Partially updates allowed.",
					parameters: [
						{
							name: "id",
							in: "path",
							required: true,
							description: "ID of the client location to update",
							schema: { type: "string" }
						}
					],
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										name: { type: "string" },
										address: { type: "string" },
										location: {
											type: "object",
											properties: {
												lat: { type: "string" },
												lng: { type: "string" }
											}
										},
										radiusMeters: { type: "number" },
										contactPerson: { type: "string" },
										contactNumber: { type: "string" },
										isActive: { type: "boolean" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Updated Successfully" },
						404: { description: "Location not found or access denied" }
					}
				}
			},
			"/api/v1/client-location/delete/{id}": {
				delete: {
					tags: ["Client Locations"],
					security: [{ bearerAuth: [] }],
					summary: "Delete Client Location (Soft Delete)",
					description: "Marks a client location as inactive. It will no longer show up in lists.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: {
						200: { description: "Deleted Successfully" },
						404: { description: "Location not found" }
					}
				}
			},

			/* ================= HOLIDAY MANAGEMENT (MISSING ROUTES) ================= */


			/* ================= ORGANIZATION TYPE MANAGEMENT ================= */
			"/api/v1/organization-type/create": {
				post: {
					tags: ["Admin - Organization Types"],
					security: [{ bearerAuth: [] }],
					summary: "Create Organization Type",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["name"],
									properties: {
										name: { type: "string", example: "Standalone" },
										description: { type: "string" }
									}
								}
							}
						}
					},
					responses: {
						201: { description: "Created Successfully", content: { "application/json": { schema: { $ref: "#/components/schemas/OrganizationType" } } } },
						400: { description: "Type already exists or missing name" }
					}
				}
			},
			"/api/v1/organization-type/all": {
				get: {
					tags: ["Admin - Organization Types"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Organization Types",
					responses: {
						200: { description: "Success", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, data: { type: "array", items: { $ref: "#/components/schemas/OrganizationType" } } } } } } }
					}
				}
			},
			"/api/v1/organization-type/update/{id}": {
				patch: {
					tags: ["Admin - Organization Types"],
					security: [{ bearerAuth: [] }],
					summary: "Update Organization Type",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										name: { type: "string" },
										description: { type: "string" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Updated Successfully" },
						404: { description: "Not found" }
					}
				}
			},
			"/api/v1/organization-type/delete/{id}": {
				delete: {
					tags: ["Admin - Organization Types"],
					security: [{ bearerAuth: [] }],
					summary: "Delete Organization Type",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: {
						200: { description: "Deleted Successfully" },
						400: { description: "Cannot delete system default types" },
						404: { description: "Not found" }
					}
				}
			},

			/* ================= ADMIN - ORGANIZATION MANAGEMENT ================= */
			"/api/v1/admin/organization/create": {
				post: {
					tags: ["Admin - Organizations"], security: [{ bearerAuth: [] }], summary: "Create Organization (Admin only)",
					description: "Creates a new organization. Note: Only the organization 'name' must be unique. 'OrganizationURL' and 'OrganizationMail' can be duplicates.",
					requestBody: { content: { "application/json": { schema: { type: "object", required: ["name", "OrganizationURL", "OrganizationMail", "description"], properties: { name: { type: "string" }, description: { type: "string" }, OrganizationURL: { type: "string" }, OrganizationMail: { type: "string" }, Address: { type: "string" }, gstNo: { type: "string" }, orgType: { type: "string", description: "Organization Type ID" }, parentOrganizationID: { type: "string", description: "Parent Organization ID (for hierarchy)" } } } } } },
					responses: { 200: { description: "Organization created" } }
				}
			},
			"/api/v1/admin/organization/delete/{id}": {
				delete: { tags: ["Admin - Organizations"], security: [{ bearerAuth: [] }], summary: "Delete Organization (Admin only)", parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], responses: { 200: { description: "Deleted" } } }
			},
			"/api/v1/admin/organization/geocode": {
				post: { tags: ["Admin - Organizations"], security: [{ bearerAuth: [] }], summary: "Forward Geocode Address (Admin)", requestBody: { content: { "application/json": { schema: { type: "object", required: ["address"], properties: { address: { type: "string" } } } } } }, responses: { 200: { description: "Geocode result" } } }
			},
			"/api/v1/admin/emp-code-config/{organizationID}": {
				get: {
					tags: ["Admin - Organizations"],
					security: [{ bearerAuth: [] }],
					summary: "Get Employee Code Config for Org",
					description: "Returns the employee code generation config (prefix, suffix, padding, sequence, etc.) for the given organization.",
					parameters: [{ in: "path", name: "organizationID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Emp code config" }, 404: { description: "Not found" } }
				},
				put: {
					tags: ["Admin - Organizations"],
					security: [{ bearerAuth: [] }],
					summary: "Update Employee Code Config for Org",
					parameters: [{ in: "path", name: "organizationID", required: true, schema: { type: "string" } }],
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { prefix: { type: "string" }, suffix: { type: "string" }, padding: { type: "integer" }, startFrom: { type: "integer" } } } } } },
					responses: { 200: { description: "Config updated" } }
				}
			},
			"/api/v1/admin/emp-code-config/{organizationID}/preview": {
				get: {
					tags: ["Admin - Organizations"],
					security: [{ bearerAuth: [] }],
					summary: "Preview Next Employee Code",
					description: "Returns what the next auto-generated employee code would look like without consuming the sequence.",
					parameters: [{ in: "path", name: "organizationID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Preview of next emp code", content: { "application/json": { schema: { type: "object", properties: { preview: { type: "string", example: "EMP0042" } } } } } } }
				}
			},
			"/api/v1/admin/emp-code-config/{organizationID}/renumber-preview": {
				post: {
					tags: ["Admin - Organizations"],
					security: [{ bearerAuth: [] }],
					summary: "Preview renumbering ALL existing Active employees under a (possibly unsaved) emp-code config",
					description: "Dry-run only — computes old→new codes without writing. Deterministic ordering by joiningDate → createdAt → _id.",
					parameters: [{ in: "path", name: "organizationID", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { segments: { type: "array", items: { type: "object" } }, separator: { type: "string" }, sequencePadLength: { type: "integer" }, sequenceStartFrom: { type: "integer" }, sequenceScope: { type: "string", enum: ["organization", "department", "designation"] } } } } } },
					responses: { 200: { description: "{ total, changed, changes: [{employeeId, oldCode, newCode, changed}] }" } }
				}
			},
			"/api/v1/admin/emp-code-config/{organizationID}/renumber-apply": {
				post: {
					tags: ["Admin - Organizations"],
					security: [{ bearerAuth: [] }],
					summary: "Apply the renumbering computed by renumber-preview — writes new empCodes for all changed Active employees",
					parameters: [{ in: "path", name: "organizationID", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { segments: { type: "array", items: { type: "object" } }, separator: { type: "string" }, sequencePadLength: { type: "integer" }, sequenceStartFrom: { type: "integer" }, sequenceScope: { type: "string" } } } } } },
					responses: { 200: { description: "Renumbered" } }
				}
			},
			"/api/v1/admin/emp-code-config/{organizationID}/group-collision-check": {
				post: {
					tags: ["Admin - Organizations"],
					security: [{ bearerAuth: [] }],
					summary: "Check whether a candidate emp-code format would collide with another company in the same group",
					description: "Used when enforceGroupUniqueEmpCodes is on — compares the candidate config's sample code against every other org in the group tree.",
					parameters: [{ in: "path", name: "organizationID", required: true, schema: { type: "string" } }],
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["segments"], properties: { segments: { type: "array", items: { type: "object" } }, separator: { type: "string" }, sequencePadLength: { type: "integer" }, sequenceStartFrom: { type: "integer" }, sequenceScope: { type: "string" }, targetOrgIds: { type: "array", items: { type: "string" } } } } } } },
					responses: { 200: { description: "{ enforced, clashes: [...] }" }, 400: { description: "segments array is required" } }
				}
			},
			"/api/v1/admin/emp-code-audit/{organizationID}": {
				get: {
					tags: ["Admin - Organizations"],
					security: [{ bearerAuth: [] }],
					summary: "Audit a group tree for cross-company employee-code clashes",
					description: "Same code assigned to employees in 2+ different orgs within the group — can only happen when enforceGroupUniqueEmpCodes was off and later turned on.",
					parameters: [{ in: "path", name: "organizationID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "{ isGroup, enforced, totalDuplicateCodes, clusters: [...] }" } }
				}
			},
			"/api/v1/admin/organization/tenant/{tenantCode}": {
				get: {
					tags: ["Admin - Organizations"],
					summary: "Look up an organization by its dedicated-tenant code",
					parameters: [{ in: "path", name: "tenantCode", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Organization" }, 404: { description: "Not found" } }
				}
			},
			"/api/v1/admin/organization/{organizationID}/subscription": {
				patch: {
					tags: ["Admin - Organizations"],
					security: [{ bearerAuth: [] }],
					summary: "Update an organization's SaaS subscription (status, plan, seat limit, trial/expiry dates, suspension policy)",
					description: "Root-only, Admin-gated. plan must be an active code in the dynamic Plan catalog.",
					parameters: [{ in: "path", name: "organizationID", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: {
						status: { type: "string", enum: ["active", "suspended", "provisioning"] },
						plan: { type: "string", description: "Plan code from the dynamic Plan catalog" },
						maxEmployees: { type: "integer", nullable: true, description: "null = unlimited" },
						trialEndsAt: { type: "string", format: "date-time" },
						subscriptionExpiresAt: { type: "string", format: "date-time" },
						suspensionPolicy: { type: "string" },
						maxHierarchyDepth: { type: "integer" },
						maxGroupCompanies: { type: "integer", nullable: true },
						isRootOrg: { type: "boolean" }
					} } } } },
					responses: { 200: { description: "Subscription updated" }, 400: { description: "Invalid status/plan/suspensionPolicy/maxEmployees" } }
				}
			},
			"/api/v1/admin/manager-dashboard": {
				get: {
					tags: ["Manager Dashboard"],
					security: [{ bearerAuth: [] }],
					summary: "Manager dashboard summary (team attendance, pending requests, KPIs) — Admin/HR view of a manager's dashboard",
					responses: { 200: { description: "Dashboard summary" } }
				}
			},
			"/api/v1/admin/organization/onboard": {
				post: { tags: ["Admin - Organizations"], security: [{ bearerAuth: [] }], summary: "Bulk Onboard Organization from Excel (HR/Admin)", description: "Upload an Excel file to create an organization with HR, employees, departments, designations, and leave types in one shot.", requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object", properties: { file: { type: "string", format: "binary" } } } } } }, responses: { 200: { description: "Organization onboarded" } } }
			},
			"/api/v1/admin/organization/bulk-create": {
				post: { tags: ["Admin - Organizations"], security: [{ bearerAuth: [] }], summary: "Bulk Create Organizations (Admin)", requestBody: { content: { "application/json": { schema: { type: "array", items: { type: "object" } } } } }, responses: { 200: { description: "Organizations created" } } }
			},

			/* ================= ADMIN - HR MANAGEMENT ================= */
			"/api/v1/admin/hr/create": {
				post: {
					tags: ["Admin - HR Management"], security: [{ bearerAuth: [] }], summary: "Create HR Account (HR-Admin/Admin)",
					requestBody: { content: { "application/json": { schema: { type: "object", required: ["firstname", "email", "password", "organizationID"], properties: { firstname: { type: "string" }, lastname: { type: "string" }, email: { type: "string" }, password: { type: "string" }, organizationID: { type: "string" }, role: { type: "string", enum: ["HR-HR", "HR-Admin", "HR-Manager"] } } } } } },
					responses: { 200: { description: "HR created" } }
				}
			},

			/* ================= ADMIN - EMPLOYEE MANAGEMENT ================= */
			"/api/v1/admin/employee/transfer": {
				post: {
					tags: ["Admin - Employee Management"], security: [{ bearerAuth: [] }], summary: "Transfer Employee to Another Organization (HR-Admin/Admin)",
					requestBody: { content: { "application/json": { schema: { type: "object", required: ["employeeID", "newOrganizationID"], properties: { employeeID: { type: "string" }, newOrganizationID: { type: "string" } } } } } },
					responses: { 200: { description: "Employee transferred" } }
				}
			},
			"/api/v1/admin/employee/eligible-managers": {
				get: { tags: ["Admin - Employee Management"], security: [{ bearerAuth: [] }], summary: "Get Eligible Managers (HR/Admin)", description: "Returns employees with role=Manager in the organization for reporting manager assignment.", responses: { 200: { description: "Eligible managers list" } } }
			},

			/* ================= ADMIN - BULK IMPORTS ================= */
			"/api/v1/admin/attendance/bulk-import": {
				post: {
					tags: ["Admin - Bulk Imports"], security: [{ bearerAuth: [] }], summary: "Bulk Import Attendance from Excel (HR/Admin)",
					description: "Upload Excel with rows=dates (Row1=identifiers, Row2=header, Row3+=data). **All or None** validation is applied per employee column.",
					requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object", required: ["file", "organizationID"], properties: { file: { type: "string", format: "binary" }, organizationID: { type: "string" } } } } } },
					responses: { 200: { description: "Attendance imported" }, 400: { description: "Validation failed" } }
				}
			},
			"/api/v1/admin/employee/leave-balances/bulk-import": {
				post: {
					tags: ["Admin - Bulk Imports"], security: [{ bearerAuth: [] }], summary: "Bulk Import Employee Leave Balances from Excel (HR/Admin)",
					description: "Upload transposed Excel where Row1=employee contact numbers, Column A=leave type names. **All or None**: aborts if any employee is not found.",
					requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object", required: ["file", "organizationID"], properties: { file: { type: "string", format: "binary" }, organizationID: { type: "string" } } } } } },
					responses: { 200: { description: "Leave balances imported" }, 400: { description: "Validation failed - import aborted" } }
				}
			},
			"/api/v1/admin/salary/bulk-import": {
				post: {
					tags: ["Admin - Bulk Imports"], security: [{ bearerAuth: [] }], summary: "Bulk Import Salaries from Excel (HR/Admin)",
					description: "Upload Excel with columns: Employee, [SalarySetName1], [SalarySetName2], ..., currency, status, month, year.",
					requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object", required: ["file", "organizationID"], properties: { file: { type: "string", format: "binary" }, organizationID: { type: "string" } } } } } },
					responses: { 200: { description: "Salaries imported" }, 400: { description: "Validation failed" } }
				}
			},
			"/api/v1/admin/incentive/bulk-import": {
				post: {
					tags: ["Admin - Bulk Imports"], security: [{ bearerAuth: [] }], deprecated: true,
					summary: "Bulk Import Incentives from Excel (HR/Admin)",
					description: "Deprecated — the frontend (AdminImportDialog.jsx) now parses the sheet client-side and calls POST /api/v1/incentive/bulk once per distinct Type, same as the JSON-body entities. Kept mounted for any mobile build still calling this URL directly. Upload Excel with columns: Identifier (ContactNumber only), Amount, Remarks. **All or None**: if any employee contact number is not found or amount is invalid, the entire import is aborted. Cleans amounts (strips ₹, $, commas).",
					requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object", required: ["file", "organizationID", "month", "year"], properties: { file: { type: "string", format: "binary" }, organizationID: { type: "string" }, month: { type: "integer", minimum: 1, maximum: 12 }, year: { type: "integer" } } } } } },
					responses: { 200: { description: "Incentives imported" }, 400: { description: "Import aborted - validation failed" } }
				}
			},


			/* ================= ADMIN - DATA VIEWS ================= */
			"/api/v1/admin/attendance/all": {
				get: { tags: ["Admin - Data Views"], security: [{ bearerAuth: [] }], deprecated: true, summary: "Get All Attendance (Admin only)", description: "Deprecated — the Admin frontend now calls GET /api/v1/attendance/all (same data, same Admin-token access, and now returns the same per-record shift-info fields this endpoint always did). Kept mounted for any mobile build still calling this URL directly.", parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }, { in: "query", name: "startDate", schema: { type: "string" } }, { in: "query", name: "endDate", schema: { type: "string" } }], responses: { 200: { description: "Attendance records" } } }
			},
			"/api/v1/admin/salary-set/all": {
				get: { tags: ["Admin - Data Views"], security: [{ bearerAuth: [] }], deprecated: true, summary: "Get All Salary Sets (Admin only)", description: "Deprecated — the Admin frontend now calls GET /api/v1/salary-set/all (same data, same Admin-token access). Kept mounted for any mobile build still calling this URL directly.", responses: { 200: { description: "Salary sets" } } }
			},
			"/api/v1/admin/request/all": {
				get: { tags: ["Admin - Data Views"], security: [{ bearerAuth: [] }], deprecated: true, summary: "Get All Requests (Admin only)", description: "Deprecated — the Admin frontend now calls GET /api/v1/generate-request/all (same data, same Admin-token access; the twin's missing hrID/status params were added). Kept mounted for any mobile build still calling this URL directly.", responses: { 200: { description: "Request records" } } }
			},
			"/api/v1/admin/leave/all": {
				get: { tags: ["Admin - Data Views"], security: [{ bearerAuth: [] }], deprecated: true, summary: "Get All Leaves (Admin only)", description: "Deprecated — the Admin frontend now calls GET /api/v1/leave/all (same data, same Admin-token access; the Admin scoping bug that previously blocked this migration is fixed). Kept mounted for any mobile build still calling this URL directly.", responses: { 200: { description: "Leave records" } } }
			},
			"/api/v1/admin/leavetype/all": {
				get: { tags: ["Admin - Data Views"], security: [{ bearerAuth: [] }], deprecated: true, summary: "Get All Leave Types (Admin only)", description: "Deprecated — the Admin frontend now calls GET /api/v1/leavetype/all (same data, same Admin-token access). Kept mounted for any mobile build still calling this URL directly.", responses: { 200: { description: "Leave types" } } }
			},
			"/api/v1/admin/employee/leave-balances/all": {
				get: { tags: ["Admin - Data Views"], security: [{ bearerAuth: [] }], deprecated: true, summary: "Get All Employees Leave Balances (Admin only)", description: "Deprecated — the frontend now calls GET /api/v1/employee/all-leave-balances, the same URL HR mode already used. That handler gained this route's `organizationID` filter (org + descendants; it previously ignored the param for Admin), the `employee.organization` field, and a leaveApprovalMode resolver keyed on the returned employees rather than the caller's scope. Kept mounted for older mobile builds.", responses: { 200: { description: "Leave balances for all employees" } } }
			},
			"/api/v1/admin/notice/all": {
				get: { tags: ["Admin - Data Views"], security: [{ bearerAuth: [] }], deprecated: true, summary: "Get All Notices (Admin only)", description: "Deprecated — the Admin frontend now calls GET /api/v1/notice/all/ (same data, same Admin-token access; frontend flattens the 4 audience buckets into one array). Kept mounted for any mobile build still calling this URL directly. NOTE: this key is shadowed at runtime by the duplicate \"/api/v1/admin/notice/all\" entry under the \"Admin - Reports\" tag later in this file — pre-existing duplicate-key bug, unrelated to this deprecation, not fixed here.", responses: { 200: { description: "Notice records" } } }
			},

			/* ================= ADMIN - DEPARTMENTS & DESIGNATIONS ================= */
			"/api/v1/admin/department/all": {
				get: {
					tags: ["Admin - Departments"],
					security: [{ bearerAuth: [] }],
					deprecated: true,
						description: "Deprecated — the frontend now calls GET /api/v1/department/all, which serves Admin, HR and permitted Employees from one handler and had this route's organizationID descendant/ancestor rollup ported into it. Kept mounted for any mobile build still calling this URL. NOTE: this key is shadowed at runtime by the duplicate \"/api/v1/admin/department/all\" entry under the \"Admin - Department\" tag later in this file — pre-existing duplicate-key bug, both annotated.",
						summary: "Get All Departments (Admin only)",
					parameters: [
						{ in: "query", name: "orgId", schema: { type: "string" }, description: "Filter departments by Organization ID" }
					],
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											message: { type: "string" },
											data: {
												type: "array",
												items: { $ref: "#/components/schemas/DepartmentResponse" }
											}
										}
									}
								}
							}
						}
					}
				}
			},
			"/api/v1/admin/department/create": {
				post: { tags: ["Admin - Departments"], security: [{ bearerAuth: [] }], deprecated: true, summary: "Create Department (Admin only)", description: "Deprecated — the frontend now calls POST /api/v1/department/create-department (same body; that handler honours isSystemDefault for an Admin token and scope-checks organizationID for everyone else). Kept mounted for older mobile builds. NOTE: shadowed at runtime by the duplicate key under the \"Admin - Department\" tag later in this file — both annotated.", requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/CreateDepartmentPayload" } } } }, responses: { 200: { description: "Created" } } }
			},
			"/api/v1/admin/department/update": {
				patch: { tags: ["Admin - Departments"], security: [{ bearerAuth: [] }], deprecated: true, summary: "Update Department (Admin only)", description: "Deprecated — the frontend now calls PATCH /api/v1/department/update-department (identical body; that handler additionally validates punchMode against the enum and coerces ot_enabled).", requestBody: { content: { "application/json": { schema: { type: "object", required: ["departmentID"], properties: { departmentID: { type: "string" }, name: { type: "string" }, description: { type: "string" } } } } } }, responses: { 200: { description: "Updated" } } }
			},
			"/api/v1/admin/department/delete": {
				delete: { tags: ["Admin - Departments"], security: [{ bearerAuth: [] }], deprecated: true, summary: "Delete Department (Admin only)", description: "Deprecated — the frontend now calls DELETE /api/v1/department/delete-department (same body, including the required action: 'delete-department' | 'delete-employee').", requestBody: { content: { "application/json": { schema: { type: "object", required: ["departmentID"], properties: { departmentID: { type: "string" } } } } } }, responses: { 200: { description: "Deleted" } } }
			},
			"/api/v1/admin/department/bulk-create": {
				post: { tags: ["Admin - Departments"], security: [{ bearerAuth: [] }], summary: "Bulk Create Departments from Excel (HR/Admin)", requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object", properties: { file: { type: "string", format: "binary" }, organizationID: { type: "string" } } } } } }, responses: { 200: { description: "Departments created" } } }
			},
			"/api/v1/admin/designation/update": {
				patch: { tags: ["Admin - Designations"], security: [{ bearerAuth: [] }], deprecated: true, summary: "Update Designation (Admin only)", description: "Deprecated — the frontend now calls PATCH /api/v1/designation/update-designation (identical body; that handler additionally validates punchMode against the enum and coerces ot_enabled).", requestBody: { content: { "application/json": { schema: { type: "object", required: ["designationID"], properties: { designationID: { type: "string" }, name: { type: "string" } } } } } }, responses: { 200: { description: "Updated" } } }
			},
			"/api/v1/admin/designation/delete": {
				delete: { tags: ["Admin - Designations"], security: [{ bearerAuth: [] }], deprecated: true, summary: "Delete Designation (Admin only)", description: "Deprecated — the frontend now calls DELETE /api/v1/designation/delete-designation, which requires action: 'delete-designation' | 'delete-employee' in the body (this retired handler ignored `action`). It also clears the designation off any Employee still back-referencing it, not just the ones listed in the designation's own employees array.", requestBody: { content: { "application/json": { schema: { type: "object", required: ["designationID"], properties: { designationID: { type: "string" } } } } } }, responses: { 200: { description: "Deleted" } } }
			},
			"/api/v1/admin/designation/bulk-create": {
				post: { tags: ["Admin - Designations"], security: [{ bearerAuth: [] }], summary: "Bulk Create Designations from Excel (HR/Admin)", requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object", properties: { file: { type: "string", format: "binary" }, organizationID: { type: "string" } } } } } }, responses: { 200: { description: "Designations created" } } }
			},

			// ─── MANAGER ─────────────────────────────────────────────────────────────
			"/api/v1/manager/dashboard": {
				get: {
					tags: ["Manager"],
					security: [{ bearerAuth: [] }],
					summary: "Manager Dashboard Stats",
					description: "Returns team-level summary for the logged-in manager: total direct reports, who is present today, absent today, on approved leave today, count of pending leave requests, and the 10 most recent team leave requests.",
					responses: {
						200: {
							description: "Dashboard data",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean", example: true },
											data: {
												type: "object",
												properties: {
													totalTeam: { type: "integer", example: 12, description: "Total direct reports" },
													presentToday: { type: "integer", example: 9, description: "Employees with an attendance record today" },
													absentToday: { type: "integer", example: 2, description: "Computed: total - present - onLeave" },
													onLeaveToday: { type: "integer", example: 1, description: "Employees on approved leave today" },
													pendingLeaves: { type: "integer", example: 3, description: "Pending leave requests from team" },
													recentLeaves: {
														type: "array",
														description: "Last 10 team leave requests",
														items: {
															type: "object",
															properties: {
																employee: { type: "object", properties: { firstname: { type: "string" }, lastname: { type: "string" }, empCode: { type: "string" } } },
																leaveType: { type: "object", properties: { name: { type: "string" } } },
																status: { type: "string", enum: ["Pending", "Approved", "Rejected"] },
																startdate: { type: "string", format: "date" },
																enddate: { type: "string", format: "date" },
																durationType: { type: "string", enum: ["Half Day", "Single Day", "Multiple Days"] },
																createdAt: { type: "string", format: "date-time" }
															}
														}
													}
												}
											}
										}
									}
								}
							}
						},
						500: { description: "Internal server error" }
					}
				}
			},
			"/api/v1/manager/team-leaves": {
				get: {
					tags: ["Manager"],
					security: [{ bearerAuth: [] }],
					summary: "Get Team Leaves",
					description: "Returns all leave requests from employees who report to this manager.",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/manager/employee-snapshot": {
				get: {
					tags: ["Manager"],
					security: [{ bearerAuth: [] }],
					summary: "Employee Snapshot — Info / Attendance / Monthly Performance (Mobile)",
					description: [
						"**One endpoint that powers the mobile employee-detail screen** (Info / Attendance / Performance tabs).",
						"Send one or many `empId`s and get back real data for each — no client-side stitching.",
						"",
						"### How to use (mobile)",
						"`GET /api/v1/manager/employee-snapshot?empId=<id>&month=6&year=2026`",
						"- **Header:** `Authorization: Bearer <employee/manager JWT>` (the logged-in manager's token).",
						"- **Single employee:** `?empId=664a1f...`",
						"- **Multiple employees:** comma-separate → `?empId=664a1f...,664b22...`",
						"- **Only the active tab:** `&sections=attendance` (or `info`, `performance`, or any CSV combo). Default = all three.",
						"- **Pick the month:** `&month=1-12&year=YYYY`. Both optional → defaults to the **current** month/year. Affects `attendance` + `performance.monthly` only; `info` is current-state.",
						"",
						"### Scope & security",
						"- The manager may only view employees in **their own team** (legacy reporting managers UNION Team-entity members) plus **their own** record.",
						"- Requested ids outside that scope are **not** queried — they come back in `meta.unauthorizedIDs`.",
						"- Each result is tagged `relationship`: `primary` (you approve them) | `matrix` (dotted-line, read-only) | `self`.",
						"- `403` only if **none** of the requested ids are in scope.",
						"",
						"### Response shape",
						"`data` is **always an array** (one object per resolved employee). Sections present depend on `sections`.",
						"`info` is curated profile data (auth secrets like password/tokens/fcmToken are never returned).",
						"`attendance.dailyAttendance` is the day-by-day breakdown; `attendance.summary` is the month roll-up.",
						"`performance.monthly` = attendance KPIs (incl. derived `attendanceRate` & `punctualityRate`, all real-computed).",
						"`performance.appraisals` = appraisal history; `performance.latestAppraisal` = most recent (null if none)."
					].join("\n"),
					parameters: [
						{ in: "query", name: "empId",    required: true,  description: "Single employee _id, or comma-separated list of _ids for multiple employees.", schema: { type: "string" }, example: "664a1f2e9c1a2b3c4d5e6f70,664a1f2e9c1a2b3c4d5e6f71" },
						{ in: "query", name: "month",    required: false, description: "Month 1-12 for attendance + monthly performance. Defaults to current month.", schema: { type: "integer", minimum: 1, maximum: 12 }, example: 6 },
						{ in: "query", name: "year",     required: false, description: "Full year for attendance + monthly performance. Defaults to current year.", schema: { type: "integer" }, example: 2026 },
						{ in: "query", name: "sections", required: false, description: "CSV of sections to build. Any of: info, attendance, performance. Defaults to all three.", schema: { type: "string" }, example: "info,attendance,performance" }
					],
					responses: {
						200: {
							description: "Per-employee snapshot array",
							content: {
								"application/json": {
									schema: { $ref: "#/components/schemas/EmployeeSnapshotResponse" },
									example: {
										success: true,
										data: [
											{
												employeeID: "664a1f2e9c1a2b3c4d5e6f70",
												empCode: "EMP0012",
												name: "Soni Devi",
												relationship: "primary",
												info: {
													firstname: "Soni", lastname: "Devi",
													email: "soni.devi@kanpeki.com", contactnumber: "9876543210",
													role: "Employee", status: "Active", separationStatus: "Active",
													probationStatus: null, employmentType: "Full-time",
													department:  { _id: "6610aa...", name: "Sales Department" },
													designation: { _id: "6610bb...", name: "Technical Trainer" },
													jobGrade: null,
													organization: { _id: "6609cc...", name: "Kanpeki Group", shortName: "KG" },
													currentShift: { _id: "6611dd...", shiftName: "General", startTime: "09:30", endTime: "18:30" },
													reportingManagers: [{ _id: "6608ee...", firstname: "Sanjay", lastname: "V", empCode: "EMP0001" }],
													matrixManagers: [],
													joiningDate: "2024-04-01T00:00:00.000Z", confirmationDate: null,
													dateOfBirth: "1995-08-15T00:00:00.000Z", resignationDate: null, lastWorkingDay: null,
													gender: "Female", maritalStatus: "Single", bloodGroup: "O+", nationality: "Indian",
													fatherName: "Ram Devi", spouseName: "",
													emergencyContact: { name: "Ram Devi", phone: "9000000000", relation: "Father" },
													currentAddress:   { street: "12 MG Road", city: "Pune", state: "Maharashtra", pincode: "411001", country: "India" },
													permanentAddress: { street: "12 MG Road", city: "Pune", state: "Maharashtra", pincode: "411001", country: "India" },
													highestQualification: "B.Tech", university: "Pune University", yearOfPassing: 2017,
													bankAccountNumber: "1234567890", bankName: "HDFC Bank", ifscCode: "HDFC0001234", bankBranch: "MG Road",
													panNumber: "ABCDE1234F", aadharNumber: "111122223333", uanNumber: "100200300400", epfNumber: "", esiNumber: "",
													noticePeriodDays: 60, probationPeriodDays: 0,
													weeklyOffs: [{ day: "Sunday", frequency: "All" }],
													lastlogin: "2026-06-12T07:18:00.000Z"
												},
												attendance: {
													month: 6, year: 2026,
													summary: {
														totalWorkingDays: 24, presentDays: 21, halfDays: 1,
														absentDays: 1, leaveDays: 1, lateDays: 3, earlyGoingDays: 0, overtimeHours: 2.5
													},
													lateDates: ["2026-06-03T00:00:00.000Z", "2026-06-07T00:00:00.000Z", "2026-06-11T00:00:00.000Z"],
													absentDates: ["2026-06-05T00:00:00.000Z"],
													earlyGoingDates: [],
													dailyAttendance: [
														{ date: "2026-06-01T00:00:00.000Z", status: "Weekly-Off" },
														{ date: "2026-06-02T00:00:00.000Z", status: "Present", shiftName: "General", firstIn: "09:32", lastOut: "18:35", isLate: false, lateMinutes: 0, isEarlyGoing: false, earlyMinutes: 0, otHours: 0, leaveType: null, hoursWorked: 9 },
														{ date: "2026-06-03T00:00:00.000Z", status: "Present", shiftName: "General", firstIn: "10:05", lastOut: "18:40", isLate: true, lateMinutes: 25, isEarlyGoing: false, earlyMinutes: 0, otHours: 0, leaveType: null, hoursWorked: 9 },
														{ date: "2026-06-04T00:00:00.000Z", status: "Leave", leaveType: "Casual Leave" },
														{ date: "2026-06-05T00:00:00.000Z", status: "Absent" }
													]
												},
												performance: {
													month: 6, year: 2026,
													monthly: {
														totalWorkingDays: 24, presentDays: 21, halfDays: 1, absentDays: 1, leaveDays: 1,
														lateDays: 3, earlyGoingDays: 0, overtimeHours: 2.5,
														attendanceRate: 87.5, punctualityRate: 87.5
													},
													appraisals: [
														{
															cycle: { _id: "6620ff...", name: "FY25-26 H1", periodType: "Half-Yearly", periodStart: "2025-04-01T00:00:00.000Z", periodEnd: "2025-09-30T00:00:00.000Z", effectiveFrom: "2025-10-01T00:00:00.000Z", status: "Closed" },
															status: "Approved", selfRatingScore: 78, managerRatingScore: 82, finalRatingScore: 80, finalGrade: "A", recommendation: "Approve",
															createdAt: "2025-10-02T05:00:00.000Z"
														}
													],
													latestAppraisal: {
														cycle: { _id: "6620ff...", name: "FY25-26 H1", status: "Closed" },
														status: "Approved", selfRatingScore: 78, managerRatingScore: 82, finalRatingScore: 80, finalGrade: "A", recommendation: "Approve",
														createdAt: "2025-10-02T05:00:00.000Z"
													}
												}
											}
										],
										meta: {
											month: 6, year: 2026,
											sections: ["info", "attendance", "performance"],
											requestedCount: 1, returnedCount: 1,
											unauthorizedIDs: [], notFoundIDs: []
										}
									}
								}
							}
						},
						400: { description: "empId missing, or invalid month/year" },
						403: { description: "None of the requested employees are in the manager's team" },
						401: { description: "Missing/expired token (gologin)" }
					}
				}
			},
			/* ===== ATTENDANCE - MISSING ROUTES ===== */
			"/api/v1/attendance/:attendanceID": {
				get: {
					tags: ["Attendance - Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Get Specific Attendance Record",
					parameters: [{ in: "path", name: "attendanceID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Attendance record" }, 404: { description: "Not found" } }
				},
				delete: {
					tags: ["Attendance - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Delete Attendance Record (HR/Admin)",
					parameters: [{ in: "path", name: "attendanceID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" } }
				}
			},
			"/api/v1/attendance/employee/{employeeID}/attendance": {
				get: {
					tags: ["Attendance - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Get Attendance by Employee ID (HR/Admin)",
					parameters: [
						{ in: "path", name: "employeeID", required: true, schema: { type: "string" } },
						{ in: "query", name: "startDate", schema: { type: "string", format: "date" } },
						{ in: "query", name: "endDate", schema: { type: "string", format: "date" } }
					],
					responses: { 200: { description: "Employee attendance history" } }
				}
			},
			"/api/v1/attendance/approve": {
				post: {
					tags: ["Attendance - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Approve Attendance Record (Manager/HR/Admin)",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["attendanceID"],
									properties: {
										attendanceID: { type: "string" },
										remarks: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Approved" } }
				}
			},
			"/api/v1/attendance/admin/override-status": {
				patch: {
					tags: ["Attendance - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Override Attendance Status (HR/Admin/Manager)",
					description: "Manually mark an employee's attendance as Absent, Present, Half Day, or Leave-Adjust for any date.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeID", "date", "status"],
									properties: {
										employeeID: { type: "string" },
										date: { type: "string", format: "date" },
										status: { type: "string", enum: ["Present", "Absent", "Half Day", "Leave-Adjust", "Weekly-Off", "Holiday"] },
										remark: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Status overridden" } }
				}
			},
			"/api/v1/attendance/admin/bulk-override-status": {
				post: {
					tags: ["Attendance - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Override Attendance Status (HR/Admin/Manager)",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["overrides"],
									properties: {
										overrides: {
											type: "array",
											items: {
												type: "object",
												properties: {
													employeeID: { type: "string" },
													date: { type: "string", format: "date" },
													status: { type: "string" },
													remark: { type: "string" }
												}
											}
										}
									}
								}
							}
						}
					},
					responses: { 200: { description: "Bulk override applied" } }
				}
			},
			"/api/v1/attendance/reports/visits": {
				get: {
					tags: ["Attendance - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Get Visit Attendance Reports (HR/Admin)",
					description: "Returns attendance records where employees checked in at client locations (visit type).",
					parameters: [
						{ in: "query", name: "startDate", schema: { type: "string", format: "date" } },
						{ in: "query", name: "endDate", schema: { type: "string", format: "date" } },
						{ in: "query", name: "employeeID", schema: { type: "string" } },
						{ in: "query", name: "organizationID", schema: { type: "string" } }
					],
					responses: { 200: { description: "Visit reports" } }
				}
			},
			"/api/v1/attendance/reports/verify-visit": {
				post: {
					tags: ["Attendance - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Verify Visit Attendance (HR/Admin)",
					description: "HR/Admin manually verifies or rejects a visit check-in record.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["attendanceID", "status"],
									properties: {
										attendanceID: { type: "string" },
										status: { type: "string", enum: ["Verified", "Rejected"] },
										remark: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Visit verified" } }
				}
			},
			"/api/v1/attendance/admin/bulk-check-in": {
				post: {
					tags: ["Attendance - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Check-in for Single Date",
					description: "Mark check-in for multiple employees on a specific date.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeIDs", "date"],
									properties: {
										employeeIDs: { type: "array", items: { type: "string" } },
										date: { type: "string", format: "date" },
										time: { type: "string", example: "09:00" },
										location: { type: "string" },
										remark: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Bulk check-in processed" } }
				}
			},
			"/api/v1/attendance/admin/bulk-check-out": {
				post: {
					tags: ["Attendance - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Check-out for Single Date",
					description: "Mark check-out for multiple employees on a specific date.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeIDs", "date"],
									properties: {
										employeeIDs: { type: "array", items: { type: "string" } },
										date: { type: "string", format: "date" },
										time: { type: "string", example: "18:00" },
										location: { type: "string" },
										remark: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Bulk check-out processed" } }
				}
			},

			/* ================= LOAN MANAGEMENT ================= */
			"/api/v1/loan/team-loan/reject/{id}": {
				patch: {
					tags: ["Loan - Manager"],
					security: [{ bearerAuth: [] }],
					summary: "Manager Reject Team Loan",
					description: "Manager rejects a team member's loan application. Status moves to 'Rejected'. Self-rejection is not allowed.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Loan ID" }],
					requestBody: {
						required: true,
						content: { "application/json": { schema: { $ref: "#/components/schemas/RejectLoanPayload" } } }
					},
					responses: {
						200: { description: "Loan rejected" },
						403: { description: "Not authorized — not a reporting manager or self-rejection attempted" },
						404: { description: "Loan not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/shifts": {
				get: {
					tags: ["Shifts"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Shifts",
					parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				},
				post: {
					tags: ["Shifts"],
					security: [{ bearerAuth: [] }],
					summary: "Create Shift",
					requestBody: { content: { "application/json": { schema: { type: "object", required: ["shiftName", "startTime", "endTime"], properties: { shiftName: { type: "string" }, startTime: { type: "string" }, endTime: { type: "string" }, color: { type: "string" } } } } } },
					responses: { 201: { description: "Created" } }
				}
			},
			"/api/v1/shifts/{id}": {
				get: {
					tags: ["Shifts"],
					security: [{ bearerAuth: [] }],
					summary: "Get Shift by ID",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				},
				put: {
					tags: ["Shifts"],
					security: [{ bearerAuth: [] }],
					summary: "Update Shift",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { shiftName: { type: "string" }, startTime: { type: "string" }, endTime: { type: "string" }, color: { type: "string" }, isActive: { type: "boolean" } } } } } },
					responses: { 200: { description: "OK" } }
				},
				delete: {
					tags: ["Shifts"],
					security: [{ bearerAuth: [] }],
					summary: "Delete Shift",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/shifts/statistics/{id}": {
				get: {
					tags: ["Shifts"],
					security: [{ bearerAuth: [] }],
					summary: "Get Shift Statistics",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/employee-shifts/bulk-assign": {
				post: {
					tags: ["Employee Shifts"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Assign Shifts to Employees",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { assignments: { type: "array", items: { type: "object", properties: { employeeID: { type: "string" }, shiftID: { type: "string" }, effectiveFrom: { type: "string", format: "date" } } } } } } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/employee-shifts/remove/{id}": {
				delete: {
					tags: ["Employee Shifts"],
					security: [{ bearerAuth: [] }],
					summary: "Remove Shift Assignment",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/employee-shifts/current/{employeeID}": {
				get: {
					tags: ["Employee Shifts"],
					security: [{ bearerAuth: [] }],
					summary: "Get Current Shift for Employee (by ID)",
					parameters: [{ in: "path", name: "employeeID", required: true, schema: { type: "string" } }, { in: "query", name: "date", schema: { type: "string", format: "date" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/employee-shifts/employees/{shiftID}": {
				get: {
					tags: ["Employee Shifts"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Employees on a Shift",
					parameters: [{ in: "path", name: "shiftID", required: true, schema: { type: "string" } }, { in: "query", name: "date", schema: { type: "string", format: "date" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/shift-schedule/": {
				post: {
					tags: ["Shift Schedule"],
					security: [{ bearerAuth: [] }],
					summary: "Create Shift Schedule Entry",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { employeeID: { type: "string" }, shiftID: { type: "string" }, date: { type: "string", format: "date" }, notes: { type: "string" } } } } } },
					responses: { 201: { description: "Created" } }
				}
			},
			"/api/v1/shift-schedule/bulk": {
				post: {
					tags: ["Shift Schedule"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Create Shift Schedule Entries",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { schedules: { type: "array", items: { type: "object" } } } } } } },
					responses: { 201: { description: "Created" } }
				}
			},
			"/api/v1/shift-schedule/generate": {
				post: {
					tags: ["Shift Schedule"],
					security: [{ bearerAuth: [] }],
					summary: "Generate Shift Schedule from Assignments",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { year: { type: "integer" }, month: { type: "integer" }, organizationID: { type: "string" } } } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/shift-schedule/date": {
				get: {
					tags: ["Shift Schedule"],
					security: [{ bearerAuth: [] }],
					summary: "Get Schedules by Date",
					parameters: [{ in: "query", name: "date", required: true, schema: { type: "string", format: "date" } }, { in: "query", name: "organizationID", schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/shift-schedule/employee": {
				get: {
					tags: ["Shift Schedule"],
					security: [{ bearerAuth: [] }],
					summary: "Get Employee Schedule (Token Based)",
					parameters: [{ in: "query", name: "startDate", schema: { type: "string", format: "date" } }, { in: "query", name: "endDate", schema: { type: "string", format: "date" } }, { in: "query", name: "date", schema: { type: "string", format: "date" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/shift-schedule/employee/{employeeID}": {
				get: {
					tags: ["Shift Schedule"],
					security: [{ bearerAuth: [] }],
					summary: "Get Employee Schedule by ID",
					parameters: [{ in: "path", name: "employeeID", required: true, schema: { type: "string" } }, { in: "query", name: "startDate", schema: { type: "string", format: "date" } }, { in: "query", name: "endDate", schema: { type: "string", format: "date" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/shift-schedule/coverage": {
				get: {
					tags: ["Shift Schedule"],
					security: [{ bearerAuth: [] }],
					summary: "Get Shift Coverage",
					parameters: [{ in: "query", name: "date", required: true, schema: { type: "string", format: "date" } }, { in: "query", name: "organizationID", schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/shift-schedule/month": {
				get: {
					tags: ["Shift Schedule"],
					security: [{ bearerAuth: [] }],
					summary: "Get Month Schedule",
					parameters: [{ in: "query", name: "month", schema: { type: "integer" } }, { in: "query", name: "year", schema: { type: "integer" } }, { in: "query", name: "organizationID", schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/shift-schedule/{id}": {
				put: {
					tags: ["Shift Schedule"],
					security: [{ bearerAuth: [] }],
					summary: "Update Shift Schedule",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object" } } } },
					responses: { 200: { description: "OK" } }
				},
				delete: {
					tags: ["Shift Schedule"],
					security: [{ bearerAuth: [] }],
					summary: "Delete Shift Schedule",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/working-hours/organization/{organizationID}": {
				get: {
					tags: ["Working Hours"],
					security: [{ bearerAuth: [] }],
					summary: "Get Working Hours by Organization",
					description: "Returns the active working hours config for the given org. Falls back to parent org hierarchy if the child has no config.",
					parameters: [{ in: "path", name: "organizationID", required: true, schema: { type: "string" } }],
					responses: {
						200: { description: "Active config for org (or nearest ancestor)", content: { "application/json": { schema: { $ref: "#/components/schemas/WorkingHoursConfig" } } } },
						404: { description: "No config found in hierarchy" }
					}
				}
			},
			"/api/v1/working-hours/weekly-offs": {
				get: {
					tags: ["Working Hours"],
					security: [{ bearerAuth: [] }],
					summary: "Get Weekly Offs for Org Hierarchy",
					description: "Returns the resolved weekly off days for the authenticated user's org (with hierarchy fallback).",
					responses: {
						200: {
							description: "Weekly off days",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											weeklyOffs: {
												type: "array",
												items: {
													type: "object",
													properties: {
														day: { type: "string", example: "Sunday" },
														frequency: { type: "string", example: "All" }
													}
												}
											}
										}
									}
								}
							}
						}
					}
				}
			},
			"/api/v1/working-hours/{id}": {
				get: {
					tags: ["Working Hours"],
					security: [{ bearerAuth: [] }],
					summary: "Get Working Hours by ID",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: {
						200: { description: "Config found", content: { "application/json": { schema: { $ref: "#/components/schemas/WorkingHoursConfig" } } } },
						404: { description: "Not found" }
					}
				},
				put: {
					tags: ["Working Hours"],
					security: [{ bearerAuth: [] }],
					summary: "Update Working Hours",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/WorkingHoursPayload" } } } },
					responses: {
						200: { description: "Updated", content: { "application/json": { schema: { $ref: "#/components/schemas/WorkingHoursConfig" } } } },
						404: { description: "Not found" }
					}
				},
				delete: {
					tags: ["Working Hours"],
					security: [{ bearerAuth: [] }],
					summary: "Delete Working Hours",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: {
						200: { description: "Deleted successfully" },
						404: { description: "Not found" }
					}
				}
			},
			"/api/v1/notice/{noticeID}": {
				get: {
					tags: ["Notice"],
					security: [{ bearerAuth: [] }],
					summary: "Get notice by ID",
					description: "Returns a single notice. For non-Admin callers the notice's `organizationID` must be in the caller's org tree (own org + descendants + ancestors) — so a child-org employee can fetch a parent-org broadcast targeted at them.",
					parameters: [{ in: "path", name: "noticeID", required: true, schema: { type: "string" } }],
					responses: {
						200: { description: "Notice", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, data: { $ref: "#/components/schemas/Notice" } } } } } },
						404: { description: "Notice not found / not in caller's org scope" }
					}
				}
			},
			"/api/v1/notice/update-notice": {
				patch: {
					tags: ["Notice"],
					security: [{ bearerAuth: [] }],
					summary: "Update a notice",
					description: "Patch any of title/content/audience/targets.\n\n**Role rules:**\n- **HR / Admin** — can patch any field including audience.\n- **Manager** — can only update notices they created (`createdby == self`). Cannot escalate `audience` to `Organization` or `Department-Specific`. New `employees`/`teams` are re-validated against the manager's scope on every patch.\n\nServer re-validates all target arrays belong to the notice's org tree.\n\nAlso syncs `Department.notice` / `Employee.notice` back-references when targets change.",
					requestBody: {
						required: true,
						content: { "application/json": { schema: {
							type: "object",
							required: ["noticeID"],
							properties: {
								noticeID:    { type: "string" },
								UpdatedData: {
									type: "object",
									properties: {
										title:       { type: "string" },
										content:     { type: "string" },
										audience:    { type: "string", enum: ["Organization", "Department-Specific", "Employee-Specific", "Team-Specific"] },
										departments: { type: "array", items: { type: "string" } },
										employees:   { type: "array", items: { type: "string" } },
										teams:       { type: "array", items: { type: "string" } }
									}
								}
							}
						} } }
					},
					responses: {
						200: { description: "Notice updated" },
						403: { description: "Manager attempted to edit a notice they didn't create / escalate audience / target outside their scope" },
						404: { description: "Notice not found" }
					}
				}
			},
			"/api/v1/notice/delete-notice/{noticeID}": {
				delete: {
					tags: ["Notice"],
					security: [{ bearerAuth: [] }],
					summary: "Delete a notice",
					description: "**Role rules:**\n- **HR / Admin** — can delete any notice in scope.\n- **Manager** — can only delete notices they created (`createdby == self`).\n\nAlso pulls the notice ID from `Department.notice` / `Employee.notice` back-reference arrays.",
					parameters: [{ in: "path", name: "noticeID", required: true, schema: { type: "string" } }],
					responses: {
						200: { description: "Notice deleted" },
						403: { description: "Manager tried to delete a notice they didn't create" },
						404: { description: "Notice not found" }
					}
				}
			},
			"/api/v1/import/departments": {
				post: {
					tags: ["Import"],
					security: [{ bearerAuth: [] }],
					summary: "Import Departments from CSV/Excel",
					requestBody: { content: { "multipart/form-data": { schema: { type: "object", properties: { file: { type: "string", format: "binary" } } } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/import/designations": {
				post: {
					tags: ["Import"],
					security: [{ bearerAuth: [] }],
					summary: "Import Designations from CSV/Excel",
					requestBody: { content: { "multipart/form-data": { schema: { type: "object", properties: { file: { type: "string", format: "binary" } } } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/import/employees": {
				post: {
					tags: ["Import"],
					security: [{ bearerAuth: [] }],
					summary: "Import Employees from CSV/Excel",
					requestBody: { content: { "multipart/form-data": { schema: { type: "object", properties: { file: { type: "string", format: "binary" } } } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/generate-request/manager-bulk-update-status": {
				patch: {
					tags: ["Generate Request"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Update Request Status (Manager)",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { requestIDs: { type: "array", items: { type: "string" } }, status: { type: "string" } } } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/salary-calculation/compute": {
				post: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Compute / Recalculate Single Employee Salary",
					description: "Computes (or recomputes) the salary for one employee for the given month and year. Considers attendance (Present/Half Day/WFH/OD = no deduction, Absent = deducted), approved leaves, WFH/OD approvals, late penalties, loans, and salary-set breakdowns. Preserves any existing waived dates, manual adjustments and hold state.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeID", "month", "year"],
									properties: {
										employeeID: { type: "string", example: "64abc123def4567890ghij12" },
										month: { type: "integer", minimum: 1, maximum: 12, example: 2 },
										year: { type: "integer", example: 2025 }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Salary calculation result including absentDays, halfDayCount, presentDays, netPay, absentDates, halfDayAbsentDates, waivedDeductionDates, etc." },
						404: { description: "Employee or salary structure not found" }
					}
				}
			},
			"/api/v1/salary-calculation/bulk-compute": {
				post: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Compute Organization Salaries (Async Job)",
					description: "Starts an async background job to compute salaries for all employees in the organization for the given month/year. Poll /bulk-job-status/{jobId} for progress.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["organizationID", "month", "year"],
									properties: {
										organizationID: { type: "string", example: "64xyz789abc1234567klmn90" },
										month: { type: "integer", minimum: 1, maximum: 12, example: 2 },
										year: { type: "integer", example: 2025 }
									}
								}
							}
						}
					},
					responses: {
						202: { description: "Job started. Returns jobId for polling." },
						400: { description: "Validation error" }
					}
				}
			},
			"/api/v1/salary-calculation/revise": {
				post: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Revise Salary — Waive Deductions / Manual Adjustments / Hold",
					description: "HR/Admin revises a computed salary record. Supports: (1) waiving individual absent-day deductions (full or half-day), (2) adding manual earning/deduction adjustments, (3) placing salary on Hold. Absent dates include both fully-absent and half-day-absent (unpaidWeight = 0.5) entries.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["calculationID"],
									properties: {
										calculationID: { type: "string", example: "64abc123def4567890ghij12", description: "SalaryCalculation document ObjectId" },
										waivedDates: {
											type: "array",
											description: "Absent dates to waive. Each entry reduces the deduction by waiveDays × perDayRate.",
											items: {
												type: "object",
												properties: {
													date: { type: "string", format: "date", example: "2025-02-04", description: "ISO date of the absent day" },
													waiveDays: { type: "number", enum: [0.5, 1], example: 1, description: "0.5 for half-day absence, 1 for full-day absence" },
													reason: { type: "string", example: "Comp-off for Saturday working" }
												}
											}
										},
										reason: { type: "string", example: "Medical emergency — waiving 2 days", description: "Top-level waive reason (shown on salary slip)" },
										manualAdjustmentAmount: { type: "number", example: 500, description: "Positive = add earning, Negative = add deduction" },
										manualAdjustmentReason: { type: "string", example: "Performance bonus" },
										adjustments: {
											type: "array",
											description: "Structured earning/deduction line items",
											items: {
												type: "object",
												properties: {
													category: { type: "string", example: "Bonus" },
													amount: { type: "number", example: 1000 },
													type: { type: "string", enum: ["Earning", "Deduction"] },
													reason: { type: "string", example: "Q1 incentive" }
												}
											}
										},
										isHold: { type: "boolean", example: false, description: "Set true to put salary on hold (will not be included in pay runs)" },
										holdReason: { type: "string", example: "Pending document verification" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Revised salary saved. Returns updated calculation with new netPay." },
						404: { description: "Calculation record not found" }
					}
				}
			},
			"/api/v1/salary-calculation/download-financial-year/{employeeId}/{financialYear}": {
				get: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Download Financial Year Salary Slips",
					parameters: [{ in: "path", name: "employeeId", required: true, schema: { type: "string" } }, { in: "path", name: "financialYear", required: true, schema: { type: "string" }, description: "e.g. 2024-25" }],
					responses: { 200: { description: "PDF file" } }
				}
			},
			"/api/v1/salary-calculation/download-range/{employeeId}/{startMonth}/{startYear}/{endMonth}/{endYear}": {
				get: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Download Custom Range Salary Slips",
					parameters: [{ in: "path", name: "employeeId", required: true, schema: { type: "string" } }, { in: "path", name: "startMonth", required: true, schema: { type: "integer" } }, { in: "path", name: "startYear", required: true, schema: { type: "integer" } }, { in: "path", name: "endMonth", required: true, schema: { type: "integer" } }, { in: "path", name: "endYear", required: true, schema: { type: "integer" } }],
					responses: { 200: { description: "PDF file" } }
				}
			},
			"/api/v1/salary-calculation/salary-slip-data/{employeeId}/{month}/{year}": {
				get: {
					tags: ["Salary Calculation"],
					security: [{ bearerAuth: [] }],
					summary: "Get Salary Slip Data by Employee ID",
					parameters: [{ in: "path", name: "employeeId", required: true, schema: { type: "string" } }, { in: "path", name: "month", required: true, schema: { type: "integer" } }, { in: "path", name: "year", required: true, schema: { type: "integer" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/salary/{salaryID}": {
				get: {
					tags: ["Salary"],
					security: [{ bearerAuth: [] }],
					summary: "Get Salary by ID",
					parameters: [{ in: "path", name: "salaryID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/salary/update-salary": {
				patch: {
					tags: ["Salary"],
					security: [{ bearerAuth: [] }],
					summary: "Update Salary",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { salaryID: { type: "string" }, basicSalary: { type: "number" } } } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/salary/delete-salary/{salaryID}": {
				delete: {
					tags: ["Salary"],
					security: [{ bearerAuth: [] }],
					summary: "Delete Salary",
					parameters: [{ in: "path", name: "salaryID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/department/{departmentID}": {
				get: {
					tags: ["Department"],
					security: [{ bearerAuth: [] }],
					summary: "Get Department by ID",
					parameters: [{ in: "path", name: "departmentID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/department/update-department": {
				patch: {
					tags: ["Department"],
					security: [{ bearerAuth: [] }],
					summary: "Update Department",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { departmentID: { type: "string" }, name: { type: "string" } } } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/department/delete-department": {
				delete: {
					tags: ["Department"],
					security: [{ bearerAuth: [] }],
					summary: "Delete Department",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { departmentID: { type: "string" } } } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/designation/{designationID}": {
				get: {
					tags: ["Designation"],
					security: [{ bearerAuth: [] }],
					summary: "Get Designation by ID",
					parameters: [{ in: "path", name: "designationID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/designation/update-designation": {
				patch: {
					tags: ["Designation"],
					security: [{ bearerAuth: [] }],
					summary: "Update Designation",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { designationID: { type: "string" }, name: { type: "string" } } } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/designation/delete-designation": {
				delete: {
					tags: ["Designation"],
					security: [{ bearerAuth: [] }],
					summary: "Delete Designation",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { designationID: { type: "string" } } } } } },
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/logs/": {
				get: {
					tags: ["Logs"],
					security: [{ bearerAuth: [] }],
					summary: "Get System Logs (Admin/HR Only)",
					parameters: [{ in: "query", name: "page", schema: { type: "integer" } }, { in: "query", name: "limit", schema: { type: "integer" } }, { in: "query", name: "action", schema: { type: "string" } }, { in: "query", name: "userID", schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},

			/* ================= REGULARIZATION REQUESTS ================= */
			"/api/v1/regularization-request/create": {
				post: {
					tags: ["Regularization Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Submit Regularization Request (Employee)",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["date", "reason", "requestType"],
									properties: {
										date: { type: "string", format: "date" },
										reason: { type: "string" },
										requestType: { type: "string", enum: ["Missing Check-in", "Missing Check-out", "Wrong Time", "Full Day Correction"] },
										requestedCheckIn: { type: "string", example: "09:00" },
										requestedCheckOut: { type: "string", example: "18:00" },
										requestedStatus: { type: "string", enum: ["Present", "Half Day", "WFH", "OD"] }
									}
								}
							}
						}
					},
					responses: { 201: { description: "Created" } }
				}
			},
			"/api/v1/regularization-request/my-requests": {
				get: {
					tags: ["Regularization Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Get My Regularization Requests (Employee)",
					responses: { 200: { description: "Success", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, data: { type: "array", items: { $ref: "#/components/schemas/RegularizationRequest" } } } } } } } }
				}
			},
			"/api/v1/regularization-request/cancel/{id}": {
				patch: {
					tags: ["Regularization Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Cancel My Pending Request (Employee)",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Cancelled" } }
				}
			},
			"/api/v1/regularization-request/all": {
				get: {
					tags: ["Regularization Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Regularization Requests (HR/Admin)",
					description: "Returns regularization requests. HR without an `organizationID` filter sees their own org + all descendant orgs. Admin without a filter sees all requests globally. Each request is populated with `employeeID` (firstname, lastname, empCode, email) and `organizationID` (name).",
					parameters: [
						{ in: "query", name: "status", schema: { type: "string" } },
						{ in: "query", name: "month", schema: { type: "string" }, description: "YYYY-MM" },
						{ in: "query", name: "organizationID", schema: { type: "string" }, description: "Filter by a specific organization ID. Pass 'all' or omit to use the default (HR = own org + descendants, Admin = everything)." }
					],
					responses: { 200: { description: "Success" } }
				}
			},
			"/api/v1/regularization-request/team": {
				get: {
					tags: ["Regularization Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Get Team Regularization Requests (Manager)",
					parameters: [
						{ in: "query", name: "status", schema: { type: "string" } },
						{ in: "query", name: "month", schema: { type: "string" }, description: "YYYY-MM" }
					],
					responses: { 200: { description: "Success" } }
				}
			},
			"/api/v1/regularization-request/update-status/{id}": {
				patch: {
					tags: ["Regularization Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Update Request Status (HR/Admin)",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["status"],
									properties: {
										status: { type: "string", enum: ["Approved", "Rejected"] },
										remark: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Updated" } }
				}
			},
			"/api/v1/regularization-request/manager-update-status/{id}": {
				patch: {
					tags: ["Regularization Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Update Team Request Status (Manager)",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["status"],
									properties: {
										status: { type: "string", enum: ["Approved", "Rejected"] },
										remark: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Updated" } }
				}
			},


			/* ================= PROFILE UPDATE REQUESTS ================= */
			"/api/v1/profile-update-request/create": {
				post: {
					tags: ["Profile Update Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Submit Profile Update Request (Employee)",
					description: "Employee submits profile field changes for manager/HR approval. Non-editable fields (empCode, designation, department, bankAccountNumber, ifscCode) are automatically stripped. Only one pending request allowed at a time.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["changes"],
									properties: {
										changes: {
											type: "object",
											description: "Map of field names to their new values. Keys must be valid Employee model fields.",
											example: {
												firstname: "Jonathan",
												contactnumber: "9123456789",
												currentAddress: { street: "123 Main St", city: "Mumbai", state: "Maharashtra", pincode: "400001", country: "India" }
											}
										},
										reason: { type: "string", description: "Optional reason for the changes", example: "Updated phone and address after relocation" }
									}
								}
							}
						}
					},
					responses: {
						201: { description: "Request submitted for approval", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, message: { type: "string" }, data: { $ref: "#/components/schemas/ProfileUpdateRequest" } } } } } },
						400: { description: "Validation error or existing pending request" },
						404: { description: "Employee not found" }
					}
				}
			},
			"/api/v1/profile-update-request/my-requests": {
				get: {
					tags: ["Profile Update Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Get My Profile Update Requests (Employee)",
					description: "Returns all profile update requests submitted by the logged-in employee, sorted by newest first.",
					responses: { 200: { description: "Success", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, data: { type: "array", items: { $ref: "#/components/schemas/ProfileUpdateRequest" } } } } } } } }
				}
			},
			"/api/v1/profile-update-request/cancel/{id}": {
				patch: {
					tags: ["Profile Update Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Cancel My Pending Request (Employee)",
					description: "Employee cancels their own pending profile update request. Only pending requests can be cancelled.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "ProfileUpdateRequest ObjectId" }],
					responses: {
						200: { description: "Request cancelled" },
						400: { description: "Request is not pending" },
						404: { description: "Request not found" }
					}
				}
			},
			"/api/v1/profile-update-request/all": {
				get: {
					tags: ["Profile Update Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Profile Update Requests (HR/Admin)",
					description: "Returns all profile update requests for the organization. Admin can filter by organizationID.",
					parameters: [
						{ in: "query", name: "status", schema: { type: "string", enum: ["All", "Pending", "Approved", "Rejected"] }, description: "Filter by status" },
						{ in: "query", name: "organizationID", schema: { type: "string" }, description: "Admin only: filter by specific organization" }
					],
					responses: { 200: { description: "Success" } }
				}
			},
			"/api/v1/profile-update-request/team": {
				get: {
					tags: ["Profile Update Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Get Team Profile Update Requests (Manager)",
					description: "Returns profile update requests from the manager's direct reports.",
					parameters: [
						{ in: "query", name: "status", schema: { type: "string", enum: ["All", "Pending", "Approved", "Rejected"] }, description: "Filter by status" }
					],
					responses: { 200: { description: "Success" } }
				}
			},
			"/api/v1/profile-update-request/update-status/{id}": {
				patch: {
					tags: ["Profile Update Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Approve or Reject Request (HR/Admin)",
					description: "HR or Admin approves/rejects a pending profile update request. On approval, changes are applied to the Employee document. If the Employee update fails (e.g., duplicate key), the approval is rolled back.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "ProfileUpdateRequest ObjectId" }],
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["status"],
									properties: {
										status: { type: "string", enum: ["Approved", "Rejected"] },
										remark: { type: "string", description: "Optional remark from approver" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Request updated" },
						400: { description: "Invalid status or approval failed" },
						404: { description: "Request not found" }
					}
				}
			},
			"/api/v1/profile-update-request/manager-update-status/{id}": {
				patch: {
					tags: ["Profile Update Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Approve or Reject Team Request (Manager)",
					description: "Manager approves/rejects a profile update request from their team. Authorization check ensures only the assigned approver can action the request.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "ProfileUpdateRequest ObjectId" }],
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["status"],
									properties: {
										status: { type: "string", enum: ["Approved", "Rejected"] },
										remark: { type: "string", description: "Optional remark from manager" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Request updated" },
						400: { description: "Invalid status or request not pending" },
						403: { description: "Not authorized to action this request" },
						404: { description: "Request not found" }
					}
				}
			},

			/* ================= SHIFT SWAP REQUESTS ================= */
			"/api/v1/shift-swap/": {
				post: {
					tags: ["Shift Swap Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Create Swap Request (Employee)",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["swapWithEmployee", "swapDate"],
									properties: {
										swapWithEmployee: { type: "string", description: "Target employee ObjectId" },
										swapDate: { type: "string", format: "date" },
										requesterReason: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 201: { description: "Created" } }
				},
				get: {
					tags: ["Shift Swap Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Swap Requests (HR/Admin)",
					parameters: [
						{ in: "query", name: "status", schema: { type: "string" } },
						{ in: "query", name: "month", schema: { type: "string" }, description: "YYYY-MM" }
					],
					responses: { 200: { description: "Success" } }
				}
			},
			"/api/v1/shift-swap/my-requests": {
				get: {
					tags: ["Shift Swap Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Get My Swap Requests (Employee)",
					responses: { 200: { description: "Success", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, data: { type: "object", properties: { sent: { type: "array", items: { $ref: "#/components/schemas/ShiftSwapRequest" } }, received: { type: "array", items: { $ref: "#/components/schemas/ShiftSwapRequest" } } } } } } } } }
				}
			}
			},
			"/api/v1/shift-swap/peer-respond/{id}": {
				patch: {
					tags: ["Shift Swap Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Peer Respond to Swap Request (Employee)",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["peerStatus"],
									properties: {
										peerStatus: { type: "string", enum: ["Approved", "Rejected"] },
										peerRemark: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Updated" } }
				}
			},
			"/api/v1/shift-swap/admin-create": {
				post: {
					tags: ["Shift Swap Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Direct Admin Create Swap (HR/Admin)",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["requestedBy", "swapWithEmployee", "swapDate"],
									properties: {
										requestedBy: { type: "string", description: "Employee A ObjectId" },
										swapWithEmployee: { type: "string", description: "Employee B ObjectId" },
										swapDate: { type: "string", format: "date" },
										requesterReason: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 201: { description: "Shift swap applied successfully" } }
				}
			},

			/* ================= SHIFT GROUP SWAP ================= */
			"/api/v1/shift-group-swap/preview": {
				get: {
					tags: ["Shift Swap Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Preview Group Shift Swap",
					description: "Returns a preview of which employees would be affected by swapping two shifts on a given date before committing.",
					parameters: [
						{ in: "query", name: "shiftAId", required: true, schema: { type: "string" } },
						{ in: "query", name: "shiftBId", required: true, schema: { type: "string" } },
						{ in: "query", name: "date", required: true, schema: { type: "string", format: "date" } },
					],
					responses: { 200: { description: "Group swap preview" }, 400: { description: "shiftAId, shiftBId and date are required / shift IDs equal / invalid date" } }
				}
			},
			"/api/v1/shift-group-swap": {
				get: {
					tags: ["Shift Swap Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Group Shift Swaps",
					responses: { 200: { description: "List of group shift swaps" } }
				},
				post: {
					tags: ["Shift Swap Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Create Group Shift Swap",
					description: "Executes a bulk shift swap between two groups of employees on a given date.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["groupA", "groupB", "swapDate"],
									properties: {
										groupA: { type: "array", items: { type: "string" } },
										groupB: { type: "array", items: { type: "string" } },
										swapDate: { type: "string", format: "date" },
										reason: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 201: { description: "Group swap created" } }
				}
			},

			/* ================= WFH / OD REQUESTS ================= */

			"/api/v1/wfh-od-request/": {
				post: {
					tags: ["WFH / OD Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Submit WFH or OD Request (Employee)",
					description: "Employee submits a Work-From-Home or On-Duty request for a specific date. One request per employee per date is allowed.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["date", "requestType", "reason"],
									properties: {
										date: { type: "string", format: "date", example: "2025-03-15", description: "Date for WFH/OD" },
										requestType: { type: "string", enum: ["WFH", "OD"], example: "WFH", description: "WFH = Work From Home, OD = On Duty (client visit)" },
										reason: { type: "string", example: "Working on critical release from home", description: "Reason for the request" },
										clientLocation: { type: "string", example: "Client Office, Andheri East", description: "Required only when requestType is OD" }
									}
								}
							}
						}
					},
					responses: {
						201: { description: "Request submitted successfully" },
						400: { description: "Validation error or duplicate request for the same date" },
						404: { description: "Employee not found" }
					}
				}
			},

			"/api/v1/wfh-od-request/range": {
			post: {
				tags: ["WFH / OD Requests"],
				security: [{ bearerAuth: [] }],
				summary: "Submit WFH or OD Request for Date Range (Employee — Web Only)",
				description: "Employee submits a WFH or OD request for a date range. One document is created per day. Duplicate dates (where a request already exists) are silently skipped and reported in the response. Uses groupId to link all days from the same submission.",
				requestBody: {
					required: true,
					content: {
						"application/json": {
							schema: {
								type: "object",
								required: ["startDate", "endDate", "requestType", "reason"],
								properties: {
									startDate: { type: "string", format: "date", example: "2025-03-10", description: "Start date of the range (inclusive)" },
									endDate: { type: "string", format: "date", example: "2025-03-14", description: "End date of the range (inclusive)" },
									requestType: { type: "string", enum: ["WFH", "OD"], example: "WFH", description: "WFH = Work From Home, OD = On Duty (client visit)" },
									reason: { type: "string", example: "Remote sprint week", description: "Reason for the request" },
									clientLocation: { type: "string", example: "Client Office, Andheri East", description: "Required only when requestType is OD" }
								}
							}
						}
					}
				},
				responses: {
					201: { description: "Requests submitted. Response includes count of created and skipped (duplicate) dates." },
					400: { description: "Validation error, invalid date range, or all dates already have a request" },
					404: { description: "Employee not found" }
				}
			}
		},

		"/api/v1/wfh-od-request/my-requests": {
				get: {
					tags: ["WFH / OD Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Get My WFH/OD Requests (Employee)",
					description: "Employee views their own WFH/OD requests with optional filters.",
					parameters: [
						{ in: "query", name: "status", required: false, schema: { type: "string", enum: ["All", "Pending", "Approved", "Rejected"] }, description: "Filter by status" },
						{ in: "query", name: "requestType", required: false, schema: { type: "string", enum: ["All", "WFH", "OD"] }, description: "Filter by request type" },
						{ in: "query", name: "startDate", required: false, schema: { type: "string", format: "date" }, description: "Filter from date (YYYY-MM-DD)" },
						{ in: "query", name: "endDate", required: false, schema: { type: "string", format: "date" }, description: "Filter to date (YYYY-MM-DD)" }
					],
					responses: { 200: { description: "List of employee's WFH/OD requests" } }
				}
			},

			"/api/v1/wfh-od-request/my/{id}": {
				delete: {
					tags: ["WFH / OD Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Cancel My Pending Request (Employee)",
					description: "Employee cancels their own WFH/OD request. Only Pending requests can be cancelled.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "WFHODRequest MongoDB ObjectId" }],
					responses: {
						200: { description: "Request cancelled successfully" },
						400: { description: "Only pending requests can be cancelled" },
						404: { description: "Request not found or does not belong to the employee" }
					}
				}
			},

			"/api/v1/wfh-od-request/admin-create": {
			post: {
				tags: ["WFH / OD Requests"],
				security: [{ bearerAuth: [] }],
				summary: "Mark WFH or OD for Employee — Single Day (Admin / HR)",
				description: "Admin or HR directly marks a WFH or OD entry for any employee for a specific date. The request is auto-approved immediately and an attendance override is upserted for that date. Admin can mark any employee; HR is restricted to their org hierarchy.",
				requestBody: {
					required: true,
					content: {
						"application/json": {
							schema: {
								type: "object",
								required: ["employeeID", "date", "requestType", "reason"],
								properties: {
									employeeID: { type: "string", example: "64abc123def4567890ghij12", description: "Target employee's MongoDB ObjectId" },
									date: { type: "string", format: "date", example: "2025-03-15", description: "Date to mark WFH/OD" },
									requestType: { type: "string", enum: ["WFH", "OD"], example: "OD", description: "WFH = Work From Home, OD = On Duty (client visit)" },
									reason: { type: "string", example: "Client visit — Powai office", description: "Reason for marking" },
									clientLocation: { type: "string", example: "Powai, Mumbai", description: "Required only when requestType is OD" }
								}
							}
						}
					}
				},
				responses: {
					201: { description: "WFH/OD marked and attendance override set. Returns populated request record." },
					400: { description: "Validation error, inactive employee, or duplicate request for the same date" },
					403: { description: "HR not authorized for this employee's organization" },
					404: { description: "Employee not found" }
				}
			}
		},

		"/api/v1/wfh-od-request/admin-create-range": {
			post: {
				tags: ["WFH / OD Requests"],
				security: [{ bearerAuth: [] }],
				summary: "Mark WFH or OD for Employee — Date Range (Admin / HR — Web Only)",
				description: "Admin or HR marks WFH or OD for an employee across a date range. One document is created per day (auto-approved). Attendance overrides are upserted for each day. Duplicate dates are silently skipped. Admin can mark any employee; HR is restricted to their org hierarchy.",
				requestBody: {
					required: true,
					content: {
						"application/json": {
							schema: {
								type: "object",
								required: ["employeeID", "startDate", "endDate", "requestType", "reason"],
								properties: {
									employeeID: { type: "string", example: "64abc123def4567890ghij12", description: "Target employee's MongoDB ObjectId" },
									startDate: { type: "string", format: "date", example: "2025-03-10", description: "Start date of the range (inclusive)" },
									endDate: { type: "string", format: "date", example: "2025-03-14", description: "End date of the range (inclusive)" },
									requestType: { type: "string", enum: ["WFH", "OD"], example: "WFH", description: "WFH = Work From Home, OD = On Duty (client visit)" },
									reason: { type: "string", example: "Remote work week approved by management", description: "Reason for marking" },
									clientLocation: { type: "string", example: "Client Site, Pune", description: "Required only when requestType is OD" }
								}
							}
						}
					}
				},
				responses: {
					201: { description: "WFH/OD marked for N days and attendance overrides set. Skipped dates reported in response." },
					400: { description: "Validation error, inactive employee, invalid date range, or all dates already exist" },
					403: { description: "HR not authorized for this employee's organization" },
					404: { description: "Employee not found" }
				}
			}
		},

		"/api/v1/wfh-od-request/all": {
				get: {
					tags: ["WFH / OD Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Get All WFH/OD Requests (HR / Admin / Manager)",
					description: "HR/Admin sees all requests scoped to their organization hierarchy. Manager sees only their direct reportees' requests (via reportingManagerIDs).",
					parameters: [
						{ in: "query", name: "status", required: false, schema: { type: "string", enum: ["All", "Pending", "Approved", "Rejected"] } },
						{ in: "query", name: "requestType", required: false, schema: { type: "string", enum: ["All", "WFH", "OD"] } },
						{ in: "query", name: "employeeID", required: false, schema: { type: "string" }, description: "Filter by specific employee ObjectId" },
						{ in: "query", name: "startDate", required: false, schema: { type: "string", format: "date" } },
						{ in: "query", name: "endDate", required: false, schema: { type: "string", format: "date" } }
					],
					responses: { 200: { description: "List of WFH/OD requests with employee and organization details" } }
				}
			},

			"/api/v1/wfh-od-request/update-status": {
				patch: {
					tags: ["WFH / OD Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Approve or Reject a Request (HR / Admin / Manager)",
					description: "Updates the status of a single WFH/OD request. On approval the attendance record for that date is upserted with overrideStatus = 'WFH' or 'OD' (counts as Present in salary calculation).",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["requestId", "status"],
									properties: {
										requestId: { type: "string", example: "64abc123def4567890ghij12", description: "WFHODRequest ObjectId" },
										status: { type: "string", enum: ["Approved", "Rejected"], example: "Approved" },
										remark: { type: "string", example: "Approved. Please stay reachable.", description: "Required when rejecting; optional for approval" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Request updated. Attendance override set on approval." },
						400: { description: "Validation error, remark missing for rejection, or request already processed" },
						403: { description: "Unauthorized — request belongs to a different org scope" },
						404: { description: "Request not found" }
					}
				}
			},

			"/api/v1/wfh-od-request/bulk-update-status": {
				patch: {
					tags: ["WFH / OD Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Approve or Reject Requests (HR / Admin / Manager)",
					description: "Bulk update status for multiple pending WFH/OD requests. Each request is authorization-checked individually — unauthorized ones are skipped and counted in the response. Manager scope: only their reportees. HR scope: org hierarchy. On approval, attendance overrides are set for each date.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["requestIds", "status"],
									properties: {
										requestIds: { type: "array", items: { type: "string" }, example: ["64abc1", "64abc2"], description: "Array of WFHODRequest ObjectIds (must be Pending)" },
										status: { type: "string", enum: ["Approved", "Rejected"], example: "Approved" },
										remark: { type: "string", example: "Approved for the day", description: "Required when status is Rejected" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Bulk update result: { processed: N, skipped: N }" },
						400: { description: "Validation error or remark missing for bulk rejection" }
					}
				}
			},

			"/api/v1/wfh-od-request/{id}": {
				delete: {
					tags: ["WFH / OD Requests"],
					security: [{ bearerAuth: [] }],
					summary: "Delete a Request (HR / Admin)",
					description: "Permanently deletes a WFH/OD request. If it was Approved, the linked attendance override (overrideStatus) is also cleared.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "WFHODRequest ObjectId" }],
					responses: {
						200: { description: "Request deleted and attendance override cleared if applicable" },
						403: { description: "Unauthorized" },
						404: { description: "Request not found" }
					}
				}
			},

			"/api/v1/manager/organization-attendance": {
				get: {
					tags: ["Manager Dashboard"],
					security: [{ bearerAuth: [] }],
					summary: "Get Organization Attendance Status for Team Members",
					parameters: [
						{ in: "query", name: "organizationID", required: true, schema: { type: "string" }, description: "Required. Organization ID." },
						{ in: "query", name: "date", required: false, schema: { type: "string", format: "date" }, description: "Optional. Date in YYYY-MM-DD format. Defaults to today." },
						{ in: "query", name: "status", required: false, schema: { type: "string", enum: ["Present", "Absent", "Leave", "W-Off"] }, description: "Optional. Filter results by specific status category." }
					],
				}
			},

			/* ================= DEPUTATION ================= */

			"/api/v1/deputation": {
				get: {
					tags: ["Deputation"],
					security: [{ bearerAuth: [] }],
					summary: "Get Deputations (HR / Admin / Manager)",
					description: "Returns deputation records grouped by employee. Filters by employeeID, organizationID (home org or deputed org), or status. Admin sees all; HR/Manager sees within their org hierarchy.",
					parameters: [
						{ in: "query", name: "employeeID", required: false, schema: { type: "string" }, description: "Filter by specific employee ObjectId" },
						{ in: "query", name: "organizationID", required: false, schema: { type: "string" }, description: "Filter by org — matches home org, toOrganizationID, or salaryOrganizationID. Pass 'all' to skip org filter." },
						{ in: "query", name: "status", required: false, schema: { type: "string", enum: ["Active", "Completed", "Cancelled"] }, description: "Filter by deputation status" }
					],
					responses: {
						200: { description: "Array of { employee: { _id, name, empCode, homeOrg, permanentSalaryOrg }, deputations: [...] }" }
					}
				}
			},

			"/api/v1/deputation/add": {
				post: {
					tags: ["Deputation"],
					security: [{ bearerAuth: [] }],
					summary: "Add Deputation for Employee (HR / Admin / Manager)",
					description: "Adds a new Active deputation for the employee. If the employee has an existing Active deputation it is automatically set to Completed before the new one is created.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeID", "toOrganizationID", "startDate"],
									properties: {
										employeeID: { type: "string", example: "64abc123def4567890ghij12", description: "Employee MongoDB ObjectId" },
										toOrganizationID: { type: "string", example: "64org456def7890123abcdef", description: "Destination organization ObjectId" },
										salaryOrganizationID: { type: "string", example: "64sal789abc1234567defghi", description: "Organization that pays the salary during deputation (optional; defaults to toOrganizationID)" },
										startDate: { type: "string", format: "date", example: "2025-04-01", description: "Deputation start date" },
										endDate: { type: "string", format: "date", example: "2025-06-30", description: "Expected end date (optional)" },
										reason: { type: "string", example: "Project support at client site", description: "Reason for deputation (optional)" }
									}
								}
							}
						}
					},
					responses: {
						201: { description: "Deputation added. Returns full deputations array for the employee." },
						400: { description: "Missing required fields" },
						404: { description: "Employee not found" }
					}
				}
			},

			"/api/v1/deputation/update": {
				patch: {
					tags: ["Deputation"],
					security: [{ bearerAuth: [] }],
					summary: "Update Deputation Details (HR / Admin / Manager)",
					description: "Edits fields of an existing deputation sub-document (dates, reason, orgs, status). Only provided fields are updated.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeID", "deputationID"],
									properties: {
										employeeID: { type: "string", example: "64abc123def4567890ghij12", description: "Employee MongoDB ObjectId" },
										deputationID: { type: "string", example: "64dep789abc1234567defghi", description: "Deputation sub-document ObjectId" },
										toOrganizationID: { type: "string", description: "New destination organization (optional)" },
										salaryOrganizationID: { type: "string", description: "New salary organization — pass null to clear (optional)" },
										startDate: { type: "string", format: "date", description: "Updated start date (optional)" },
										endDate: { type: "string", format: "date", description: "Updated end date — pass null to clear (optional)" },
										reason: { type: "string", description: "Updated reason (optional)" },
										status: { type: "string", enum: ["Active", "Completed", "Cancelled"], description: "Updated status (optional)" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Deputation updated. Returns the updated deputation sub-document." },
						404: { description: "Employee or deputation not found" }
					}
				}
			},

			"/api/v1/deputation/end": {
				patch: {
					tags: ["Deputation"],
					security: [{ bearerAuth: [] }],
					summary: "End or Cancel a Deputation (HR / Admin / Manager)",
					description: "Marks a deputation as Completed or Cancelled. Sets the endDate to the provided date (or today if not provided).",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeID", "deputationID", "action"],
									properties: {
										employeeID: { type: "string", example: "64abc123def4567890ghij12", description: "Employee MongoDB ObjectId" },
										deputationID: { type: "string", example: "64dep789abc1234567defghi", description: "Deputation sub-document ObjectId" },
										action: { type: "string", enum: ["complete", "cancel"], example: "complete", description: "'complete' → status Completed; 'cancel' → status Cancelled" },
										endDate: { type: "string", format: "date", example: "2025-06-30", description: "End date to record (optional; defaults to today)" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Deputation ended/cancelled. Returns the updated deputation sub-document." },
						404: { description: "Employee or deputation not found" }
					}
				}
			},

			"/api/v1/deputation/set-permanent-salary-org": {
				patch: {
					tags: ["Deputation"],
					security: [{ bearerAuth: [] }],
					summary: "Set Permanent Salary Organization (HR / Admin / Manager)",
					description: "Overrides the employee's permanent salary organization (Employee.salaryOrganizationID). This is used when an employee's salary should always be billed to a different org regardless of deputation. Pass null to clear the override.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeID"],
									properties: {
										employeeID: { type: "string", example: "64abc123def4567890ghij12", description: "Employee MongoDB ObjectId" },
										salaryOrganizationID: { type: "string", nullable: true, example: "64sal789abc1234567defghi", description: "Organization ObjectId to set as permanent salary org. Pass null to clear." }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Permanent salary org updated successfully" },
						404: { description: "Employee not found" }
					}
				}
			},

			/* ================= SALARY SETS (COMPONENTS) ================= */
			"/api/v1/salary-set/create-salary": {
				post: {
					tags: ["Salary Set"],
					security: [{ bearerAuth: [] }],
					summary: "Create Salary Set",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/SalarySet" } } } },
					responses: { 201: { description: "Created" } }
				}
			},
			"/api/v1/admin/salary-set/bulk-create": {
				post: {
					tags: ["Admin - Salary"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Create Salary Sets",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/BulkSalarySetPayload" } } } },
					responses: { 201: { description: "Created" } }
				}
			},

			/* ================= LEAVE TYPE MANAGEMENT ================= */
			"/api/v1/admin/leavetype/bulk-create": {
				post: {
					tags: ["Admin - Leave"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Create Leave Types",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/BulkLeaveTypePayload" } } } },
					responses: { 201: { description: "Created" } }
				}
			},

			/* ================= WORKING HOURS & POLICIES ================= */

			/* ================= EXCEL IMPORTS ================= */

			/* ================= APPRAISAL MODULE ================= */
			// Appraisal Templates
			"/api/v1/appraisal-template/save": {
				post: {
					tags: ["Appraisal - Templates"],
					security: [{ bearerAuth: [] }],
					summary: "Create or Update Appraisal Template (single upsert endpoint)",
					description: "Body.id present → updates that template; absent → creates a new one. Replaces the old separate create/update routes.",
					requestBody: { content: { "application/json": { schema: { allOf: [{ $ref: "#/components/schemas/AppraisalTemplate" }, { type: "object", properties: { id: { type: "string", description: "Omit to create; pass an existing template's _id to update it" } } }] } } } },
					responses: { 200: { description: "Created or updated" } }
				}
			},
			"/api/v1/appraisal-template/all": {
				get: {
					tags: ["Appraisal - Templates"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Templates",
					parameters: [
						{ in: "query", name: "search", schema: { type: "string" }, description: "Case-insensitive match against name/description" },
						{ in: "query", name: "organizationID", schema: { type: "string" }, description: "Narrow to one organization (+ its descendants); Admin sees all when omitted" },
						{ in: "query", name: "isActive", schema: { type: "string", enum: ["true", "false"] } },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 20 } }
					],
					responses: { 200: { description: "OK — { success, data, pagination: { total, page, limit, pages } }" } }
				}
			},
			"/api/v1/appraisal-template/one/{id}": {
				get: {
					tags: ["Appraisal - Templates"],
					security: [{ bearerAuth: [] }],
					summary: "Get Template by ID",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/appraisal-template/delete/{id}": {
				delete: {
					tags: ["Appraisal - Templates"],
					security: [{ bearerAuth: [] }],
					summary: "Delete Template",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" } }
				}
			},

			// Appraisal Cycles
			"/api/v1/appraisal-cycle/save": {
				post: {
					tags: ["Appraisal - Cycles"],
					security: [{ bearerAuth: [] }],
					summary: "Create or Update Appraisal Cycle (single upsert endpoint)",
					description: "Body.id present → updates that cycle (Draft: all fields; Active/Closed/Completed: only name/deadlines/effectiveFrom/notes/bellCurve); absent → creates a new Draft cycle. Replaces the old separate create/update routes.",
					requestBody: { content: { "application/json": { schema: { allOf: [{ $ref: "#/components/schemas/AppraisalCycle" }, { type: "object", properties: { id: { type: "string", description: "Omit to create; pass an existing cycle's _id to update it" } } }] } } } },
					responses: { 200: { description: "Created or updated" } }
				}
			},
			"/api/v1/appraisal-cycle/all": {
				get: {
					tags: ["Appraisal - Cycles"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Cycles",
					parameters: [
						{ in: "query", name: "search", schema: { type: "string" }, description: "Case-insensitive match against cycle name" },
						{ in: "query", name: "organizationID", schema: { type: "string" }, description: "Narrow to one organization (+ its descendants); Admin sees all when omitted" },
						{ in: "query", name: "status", schema: { type: "string", enum: ["Draft", "Active", "Closed", "Completed"] } },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 20 } }
					],
					responses: { 200: { description: "OK — { success, data, pagination: { total, page, limit, pages } }" } }
				}
			},
			"/api/v1/appraisal-cycle/one/{id}": {
				get: {
					tags: ["Appraisal - Cycles"],
					security: [{ bearerAuth: [] }],
					summary: "Get Cycle by ID",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/appraisal-cycle/activate/{id}": {
				patch: {
					tags: ["Appraisal - Cycles"],
					security: [{ bearerAuth: [] }],
					summary: "Activate Appraisal Cycle",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Activated" } }
				}
			},
			"/api/v1/appraisal-cycle/close/{id}": {
				patch: {
					tags: ["Appraisal - Cycles"],
					security: [{ bearerAuth: [] }],
					summary: "Close Appraisal Cycle",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Closed" } }
				}
			},
			"/api/v1/appraisal-cycle/delete/{id}": {
				delete: {
					tags: ["Appraisal - Cycles"],
					security: [{ bearerAuth: [] }],
					summary: "Delete Appraisal Cycle",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" } }
				}
			},
			"/api/v1/appraisal-cycle/stats/{id}": {
				get: {
					tags: ["Appraisal - Cycles"],
					security: [{ bearerAuth: [] }],
					summary: "Get Cycle Statistics",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},

			// Appraisals
			"/api/v1/appraisal/my": {
				get: {
					tags: ["Appraisal - Reviews"],
					security: [{ bearerAuth: [] }],
					summary: "Get My Appraisals",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/appraisal/submit-self": {
				post: {
					tags: ["Appraisal - Reviews"],
					security: [{ bearerAuth: [] }],
					summary: "Submit Self Assessment",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										cycleId: { type: "string" },
										ratings: { type: "object" },
										comments: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Submitted" } }
				}
			},
			"/api/v1/appraisal/my-team": {
				get: {
					tags: ["Appraisal - Reviews"],
					security: [{ bearerAuth: [] }],
					summary: "Get Team Appraisals (Manager)",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/appraisal/submit-manager-review": {
				post: {
					tags: ["Appraisal - Reviews"],
					security: [{ bearerAuth: [] }],
					summary: "Submit Manager Review",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										appraisalId: { type: "string" },
										managerRatings: { type: "object" },
										managerComments: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Submitted" } }
				}
			},
			"/api/v1/appraisal/approve": {
				post: {
					tags: ["Appraisal - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "HR Final Approval",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										appraisalId: { type: "string" },
										incrementAmount: { type: "number" },
										effectiveDate: { type: "string", format: "date" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Approved" } }
				}
			},

			// Reports & Letters
			"/api/v1/appraisal/reports/cycle-summary": {
				get: {
					tags: ["Appraisal - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Get Cycle Summary Report",
					parameters: [
						{ in: "query", name: "cycleId", required: true, schema: { type: "string" } },
						{ in: "query", name: "organizationID", schema: { type: "string" }, description: "Narrow to one organization (+ its descendants)" }
					],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/appraisal/reports/employee-history": {
				get: {
					tags: ["Appraisal - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Get Employee Appraisal History",
					description: "Employees may only view their own history; HR/Admin/Manager can pass employeeId to view any employee's.",
					parameters: [
						{ in: "query", name: "employeeId", schema: { type: "string" }, description: "Required for HR/Admin/Manager; ignored (self) for Employee role" },
						{ in: "query", name: "organizationID", schema: { type: "string" }, description: "Narrow to one organization (+ its descendants)" }
					],
					responses: { 200: { description: "OK" }, 400: { description: "employeeId is required" } }
				}
			},

			/* ================= PERFORMANCE: GOALS (Phase B) ================= */
			// Three list surfaces on ONE resource router, differing by SCOPE not by role
			// prefix: /my is self-service, /my-team is the caller's resolved team, /all is
			// org-wide. Same shape the Appraisal and Leave modules already use, and the
			// `/my-*` + `/team-*` convention in API_ARCHITECTURE.md §9.
			"/api/v1/goal/my": {
				get: {
					tags: ["Performance - Goals"],
					security: [{ bearerAuth: [] }],
					summary: "Get My Goals",
					description: "The caller's own goals. Employee token.",
					parameters: [
						{ in: "query", name: "search", schema: { type: "string" } },
						{ in: "query", name: "status", schema: { type: "string", enum: ["Not-Started", "In-Progress", "Completed", "Cancelled"] } },
						{ in: "query", name: "category", schema: { type: "string" } },
						{ in: "query", name: "cycleId", schema: { type: "string" } },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 20, maximum: 200 } }
					],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/goal/for-cycle/{cycleId}": {
				get: {
					tags: ["Performance - Goals"],
					security: [{ bearerAuth: [] }],
					summary: "Get My Goals For An Appraisal Cycle",
					description: "Goals tagged to the cycle, plus untagged goals whose due date falls inside the cycle's performance period. This is the list the self-assessment screen scores.",
					parameters: [
						{ in: "path", name: "cycleId", required: true, schema: { type: "string" } }
					],
					responses: { 200: { description: "OK" }, 404: { description: "Cycle not found" } }
				}
			},
			"/api/v1/goal/my-team": {
				get: {
					tags: ["Performance - Goals"],
					security: [{ bearerAuth: [] }],
					summary: "Get Team Goals (Manager)",
					description: "Goals of the caller's resolved team (reporting + matrix + team entity + host-manager deputations). `employeeId` may only narrow within that team.",
					parameters: [
						{ in: "query", name: "employeeId", schema: { type: "string" }, description: "Narrow to one report. 403 if they are not in your team." },
						{ in: "query", name: "search", schema: { type: "string" } },
						{ in: "query", name: "status", schema: { type: "string", enum: ["Not-Started", "In-Progress", "Completed", "Cancelled"] } },
						{ in: "query", name: "category", schema: { type: "string" } },
						{ in: "query", name: "cycleId", schema: { type: "string" } },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 20, maximum: 200 } }
					],
					responses: { 200: { description: "OK" }, 403: { description: "That employee is not in your team" } }
				}
			},
			"/api/v1/goal/all": {
				get: {
					tags: ["Performance - Goals"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Goals (HR/Admin)",
					description: "Every goal in the caller's org scope. Requires APPRAISAL_VIEW (or HR/Admin role).",
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" }, description: "Narrow to one organization (+ its descendants)" },
						{ in: "query", name: "employeeId", schema: { type: "string" } },
						{ in: "query", name: "search", schema: { type: "string" } },
						{ in: "query", name: "status", schema: { type: "string", enum: ["Not-Started", "In-Progress", "Completed", "Cancelled"] } },
						{ in: "query", name: "category", schema: { type: "string" } },
						{ in: "query", name: "cycleId", schema: { type: "string" } },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 20, maximum: 200 } }
					],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/goal/reports/progress-summary": {
				get: {
					tags: ["Performance - Goals"],
					security: [{ bearerAuth: [] }],
					summary: "Goal Progress Summary",
					description: "Totals, average progress, employees with goals, and overdue count for the caller's org scope.",
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "cycleId", schema: { type: "string" } }
					],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/goal/one/{id}": {
				get: {
					tags: ["Performance - Goals"],
					security: [{ bearerAuth: [] }],
					summary: "Get Goal By Id",
					description: "Self, the employee's manager, or HR/Admin in scope.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" }, 403: { description: "Not authorized" }, 404: { description: "Goal not found" } }
				}
			},
			"/api/v1/goal/save": {
				post: {
					tags: ["Performance - Goals"],
					security: [{ bearerAuth: [] }],
					summary: "Create Or Update A Goal",
					description: "Single upsert — `id` in the body decides create vs update. Gated by the `appraisalModuleEnabled` org toggle (create entry point).",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										id: { type: "string", description: "Present = update that goal; absent = create a new one" },
										employeeID: { type: "string", description: "Whose goal. Defaults to the caller when omitted. Ignored on update — a goal cannot change owner." },
										title: { type: "string" },
										description: { type: "string" },
										category: { type: "string", enum: ["Individual", "Team", "Organizational", "Development"] },
										weightage: { type: "number", minimum: 0, maximum: 100, description: "Relative weight within the employee's goal set. Not required to sum to 100 — scoring normalizes by the weight actually present." },
										measurementType: { type: "string", enum: ["Percentage", "Number", "Currency", "Milestone"] },
										targetValue: { type: "number" },
										currentValue: { type: "number" },
										unit: { type: "string" },
										progress: { type: "number", minimum: 0, maximum: 100 },
										startDate: { type: "string", format: "date", nullable: true },
										dueDate: { type: "string", format: "date", nullable: true },
										status: { type: "string", enum: ["Not-Started", "In-Progress", "Completed", "Cancelled"] },
										maxScore: { type: "number", minimum: 1, description: "Scale this goal is rated on inside an appraisal" },
										appraisalCycleID: { type: "string", nullable: true },
										parentGoalID: { type: "string", nullable: true, description: "Cascading — the goal this one rolls up into" }
									},
									required: ["title"]
								}
							}
						}
					},
					responses: { 200: { description: "Saved" }, 400: { description: "Validation error" }, 403: { description: "Not authorized for this employee, or module disabled" } }
				}
			},
			"/api/v1/goal/check-in": {
				post: {
					tags: ["Performance - Goals"],
					security: [{ bearerAuth: [] }],
					summary: "Record Goal Progress",
					description: "Appends to the goal's check-in log AND moves the goal's own progress/status forward. A check-in never revives a Cancelled goal.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										goalId: { type: "string" },
										progress: { type: "number", minimum: 0, maximum: 100 },
										currentValue: { type: "number" },
										note: { type: "string" }
									},
									required: ["goalId"]
								}
							}
						}
					},
					responses: { 200: { description: "Progress updated" }, 403: { description: "Not authorized" }, 404: { description: "Goal not found" } }
				}
			},
			"/api/v1/goal/score": {
				post: {
					tags: ["Performance - Goals"],
					security: [{ bearerAuth: [] }],
					summary: "Score A Goal",
					description: "Only the subject may write `selfScore`; only a manager/HR may write `managerScore`.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										goalId: { type: "string" },
										selfScore: { type: "number" },
										selfRemark: { type: "string" },
										managerScore: { type: "number" },
										managerRemark: { type: "string" }
									},
									required: ["goalId"]
								}
							}
						}
					},
					responses: { 200: { description: "Scored" }, 400: { description: "Score out of range" }, 403: { description: "Wrong side of the review" } }
				}
			},
			"/api/v1/goal/delete/{id}": {
				delete: {
					tags: ["Performance - Goals"],
					security: [{ bearerAuth: [] }],
					summary: "Delete A Goal",
					description: "Refused while other goals cascade from this one. Any score already snapshotted onto a submitted appraisal is unaffected.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" }, 400: { description: "Child goals cascade from this one" }, 403: { description: "Not authorized" } }
				}
			},

			/* ================= PERFORMANCE: CONTINUOUS FEEDBACK (Phase B) ================= */
			// Visibility contract, enforced per row in the controller:
			//   Private -> the AUTHOR only (not the subject, not their manager, not HR).
			//   Shared  -> author + subject + subject's managers + HR/Admin in scope.
			// Every list also ORs in the caller's own notes regardless of visibility.
			"/api/v1/continuous-feedback/my": {
				get: {
					tags: ["Performance - Feedback"],
					security: [{ bearerAuth: [] }],
					summary: "Get Feedback About Me",
					description: "Shared notes about the caller, plus anything the caller wrote.",
					parameters: [
						{ in: "query", name: "type", schema: { type: "string", enum: ["Feedback", "OneOnOne"] } },
						{ in: "query", name: "cycleId", schema: { type: "string" } },
						{ in: "query", name: "goalId", schema: { type: "string" } },
						{ in: "query", name: "sentiment", schema: { type: "string", enum: ["Praise", "Constructive", "Neutral"] } },
						{ in: "query", name: "from", schema: { type: "string", format: "date" } },
						{ in: "query", name: "to", schema: { type: "string", format: "date" } },
						{ in: "query", name: "search", schema: { type: "string" } },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 20, maximum: 200 } }
					],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/continuous-feedback/given": {
				get: {
					tags: ["Performance - Feedback"],
					security: [{ bearerAuth: [] }],
					summary: "Get Feedback I Wrote",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/continuous-feedback/my-team": {
				get: {
					tags: ["Performance - Feedback"],
					security: [{ bearerAuth: [] }],
					summary: "Get Feedback About My Team (Manager)",
					parameters: [
						{ in: "query", name: "employeeId", schema: { type: "string" }, description: "Narrow to one report. 403 if they are not in your team." }
					],
					responses: { 200: { description: "OK" }, 403: { description: "That employee is not in your team" } }
				}
			},
			"/api/v1/continuous-feedback/all": {
				get: {
					tags: ["Performance - Feedback"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Shared Feedback (HR/Admin)",
					description: "Shared notes across the caller's org scope. Private notes are NEVER returned here — by design.",
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "employeeId", schema: { type: "string" } },
						{ in: "query", name: "cycleId", schema: { type: "string" } }
					],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/continuous-feedback/for-appraisal": {
				get: {
					tags: ["Performance - Feedback"],
					security: [{ bearerAuth: [] }],
					summary: "Feedback Roll-up For One Appraisal",
					description: "Every Shared note about one employee inside one cycle's performance period, plus a tally (`summary`). Matches on the stamped cycle OR the date window, so notes written before the cycle existed still roll up.",
					parameters: [
						{ in: "query", name: "cycleId", required: true, schema: { type: "string" } },
						{ in: "query", name: "employeeId", schema: { type: "string" }, description: "Defaults to the caller. Reading someone else's needs the same authority as writing about them." }
					],
					responses: { 200: { description: "OK" }, 400: { description: "cycleId is required" }, 403: { description: "Not authorized" } }
				}
			},
			"/api/v1/continuous-feedback/one/{id}": {
				get: {
					tags: ["Performance - Feedback"],
					security: [{ bearerAuth: [] }],
					summary: "Get One Note",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" }, 403: { description: "Private to its author, or not authorized" }, 404: { description: "Note not found" } }
				}
			},
			"/api/v1/continuous-feedback/save": {
				post: {
					tags: ["Performance - Feedback"],
					security: [{ bearerAuth: [] }],
					summary: "Create Or Update A Note",
					description: "Single upsert — `id` in the body decides create vs update. Only the AUTHOR may update. `appraisalCycleID` is auto-stamped from `meetingDate`, never supplied by the client. Gated by the `appraisalModuleEnabled` org toggle (create entry point).",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										id: { type: "string", description: "Present = update that note (author only)" },
										type: { type: "string", enum: ["Feedback", "OneOnOne"], default: "Feedback" },
										employeeID: { type: "string", description: "Who the note is about. Defaults to the caller." },
										goalID: { type: "string", nullable: true, description: "Must belong to the same employee" },
										title: { type: "string" },
										content: { type: "string" },
										sentiment: { type: "string", enum: ["Praise", "Constructive", "Neutral"] },
										visibility: { type: "string", enum: ["Shared", "Private"], default: "Shared" },
										meetingDate: { type: "string", format: "date" },
										agenda: { type: "string", description: "1:1 only" },
										actionItems: {
											type: "array",
											items: {
												type: "object",
												properties: {
													text: { type: "string" },
													dueDate: { type: "string", format: "date", nullable: true },
													completed: { type: "boolean" }
												}
											}
										}
									},
									required: ["content"]
								}
							}
						}
					},
					responses: { 200: { description: "Saved" }, 400: { description: "Validation error" }, 403: { description: "Not the author, not authorized for this employee, or module disabled" } }
				}
			},
			"/api/v1/continuous-feedback/toggle-action-item": {
				post: {
					tags: ["Performance - Feedback"],
					security: [{ bearerAuth: [] }],
					summary: "Tick / Untick A 1:1 Action Item",
					description: "Open to the author AND the subject — an action item is usually the employee's to close.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										feedbackId: { type: "string" },
										index: { type: "integer", minimum: 0 },
										completed: { type: "boolean" }
									},
									required: ["feedbackId", "index"]
								}
							}
						}
					},
					responses: { 200: { description: "Updated" }, 400: { description: "Action item not found" }, 403: { description: "Not the author or the employee" } }
				}
			},
			"/api/v1/continuous-feedback/delete/{id}": {
				delete: {
					tags: ["Performance - Feedback"],
					security: [{ bearerAuth: [] }],
					summary: "Delete A Note",
					description: "Author only. HR can read Shared notes but must not rewrite or remove someone else's words.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" }, 403: { description: "Only the author can delete this note" } }
				}
			},

			/* ================= PERFORMANCE: 360° PEER REVIEW (§5c) ================= */
			// Anonymity contract, enforced in HandleGetPeerReviewsForAppraisal:
			//   The NOMINATION LIST always carries names (the manager has to chase people).
			//   Review CONTENT is unattributed for everyone but HR/Admin when the template is
			//   anonymous, and is withheld entirely until 2 reviews are in — one unattributed
			//   response beside a list showing exactly one "Submitted" is not anonymous.
			"/api/v1/peer-review/my-pending": {
				get: {
					tags: ["Performance - 360°"],
					security: [{ bearerAuth: [] }],
					summary: "Reviews I Have Been Asked To Give",
					description: "Any employee can be nominated, so this needs no appraisal permission — it is hard-scoped to the caller's own invitations. Never exposes the subject's own scores.",
					parameters: [
						{ in: "query", name: "status", schema: { type: "string", enum: ["Invited", "Submitted", "Declined"], default: "Invited" } },
						{ in: "query", name: "cycleId", schema: { type: "string" } },
						{ in: "query", name: "search", schema: { type: "string" }, description: "Filters on the subject's name/code, applied page-locally" },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 20, maximum: 200 } }
					],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/peer-review/one/{id}": {
				get: {
					tags: ["Performance - 360°"],
					security: [{ bearerAuth: [] }],
					summary: "Open One Review Form",
					description: "The nominated reviewer only. This is the one endpoint where review content is attributable, so nobody else may read it — HR reads content through /for-appraisal, where the anonymity contract is applied.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" }, 403: { description: "This review was not assigned to you" }, 404: { description: "Not found" } }
				}
			},
			"/api/v1/peer-review/submit": {
				post: {
					tags: ["Performance - 360°"],
					security: [{ bearerAuth: [] }],
					summary: "Submit A 360° Review",
					description: "Re-editable until the cycle's manager-review deadline passes or the appraisal is Approved/Rejected. Scores merge onto the question snapshot frozen at nomination, so a template edited since cannot change what was answered. Re-aggregates Appraisal.peerScores on success.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										reviewId: { type: "string" },
										scores: {
											type: "array",
											description: "Partial submission is allowed — unscored questions drop out of the weighting rather than counting as zero.",
											items: {
												type: "object",
												properties: {
													criteriaName: { type: "string" },
													score: { type: "number" },
													remark: { type: "string" }
												}
											}
										},
										strengths: { type: "string" },
										improvements: { type: "string" },
										overallRemark: { type: "string" }
									},
									required: ["reviewId", "scores"]
								}
							}
						}
					},
					responses: { 200: { description: "Submitted" }, 400: { description: "Score out of range, nothing scored, deadline passed, or cycle closed" }, 403: { description: "This review was not assigned to you" } }
				}
			},
			"/api/v1/peer-review/decline": {
				post: {
					tags: ["Performance - 360°"],
					security: [{ bearerAuth: [] }],
					summary: "Decline A Review Invitation",
					description: "\"I have never worked with this person\" is better data than a guessed rating. Declining after submitting retracts the review from the aggregate.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: { reviewId: { type: "string" }, declineReason: { type: "string" } },
									required: ["reviewId"]
								}
							}
						}
					},
					responses: { 200: { description: "Declined" }, 403: { description: "This review was not assigned to you" } }
				}
			},
			"/api/v1/peer-review/for-appraisal": {
				get: {
					tags: ["Performance - 360°"],
					security: [{ bearerAuth: [] }],
					summary: "The 360° Panel For One Appraisal",
					description: "Subject, their manager, or HR in scope. Returns the nomination list (always named), the aggregate, and review content subject to the anonymity contract — see `identitiesHidden` and `contentWithheld` in the response.",
					parameters: [{ in: "query", name: "appraisalId", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" }, 403: { description: "Not authorized for this appraisal" }, 404: { description: "Appraisal not found" } }
				}
			},
			"/api/v1/peer-review/nominate": {
				post: {
					tags: ["Performance - 360°"],
					security: [{ bearerAuth: [] }],
					summary: "Nominate 360° Reviewers",
					description: "The subject's manager or HR in scope — NOT the subject themselves, by design. Partial success: each rejected nomination comes back in `skipped` with a reason rather than failing the batch.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										appraisalId: { type: "string" },
										reviewers: {
											type: "array",
											items: {
												type: "object",
												properties: {
													reviewerID: { type: "string" },
													reviewerType: { type: "string", enum: ["Peer", "Subordinate", "Skip-Level", "Other"], default: "Peer" }
												},
												required: ["reviewerID"]
											}
										}
									},
									required: ["appraisalId", "reviewers"]
								}
							}
						}
					},
					responses: { 200: { description: "Nominated (check `skipped`)" }, 400: { description: "360° not enabled on this template, appraisal already closed, or template has no questions" }, 403: { description: "Not authorized, or module disabled" } }
				}
			},
			"/api/v1/peer-review/delete/{id}": {
				delete: {
					tags: ["Performance - 360°"],
					security: [{ bearerAuth: [] }],
					summary: "Remove A Reviewer",
					description: "Removing an already-submitted review withdraws it from the score — the aggregate is recomputed immediately.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Removed" }, 400: { description: "Appraisal already Approved/Rejected" }, 403: { description: "Not authorized" } }
				}
			},
			"/api/v1/peer-review/all": {
				get: {
					tags: ["Performance - 360°"],
					security: [{ bearerAuth: [] }],
					summary: "All 360° Reviews (HR)",
					description: "HR/Admin, org-scoped. Names are always present: HR is never anonymised.",
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "cycleId", schema: { type: "string" } },
						{ in: "query", name: "status", schema: { type: "string", enum: ["Invited", "Submitted", "Declined"] } },
						{ in: "query", name: "employeeId", schema: { type: "string" } },
						{ in: "query", name: "reviewerType", schema: { type: "string", enum: ["Peer", "Subordinate", "Skip-Level", "Other"] } },
						{ in: "query", name: "search", schema: { type: "string" }, description: "Reviewer name" },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 20, maximum: 200 } }
					],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/appraisal/reports/nine-box": {
				get: {
					tags: ["Appraisal - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "9-Box Grid (Performance × Potential)",
					description: "Performance is `finalRatingScore ?? managerRatingScore` (so the grid works during calibration, not only after approval); potential is `hrPotentialRating ?? potentialRating`. Bands are fixed thirds / 1-2,3,4-5 so the grid means the same thing in every org. Employees missing either axis come back in `unrated` with which axis is missing.",
					parameters: [
						{ in: "query", name: "cycleId", required: true, schema: { type: "string" } },
						{ in: "query", name: "organizationID", schema: { type: "string" } }
					],
					responses: { 200: { description: "OK" }, 400: { description: "cycleId is required" } }
				}
			},
			/* ================= PERFORMANCE: IMPROVEMENT PLANS (§5e) ================= */
			// Access model: HR in org scope, or the employee's manager, may write. The SUBJECT
			// may only read their own plans and acknowledge them — never open, edit or close one.
			// Draft plans are never returned to the subject: a plan still being written is not
			// yet a plan, and is not how someone should first hear about it.
			"/api/v1/pip/my": {
				get: {
					tags: ["Performance - PIP"],
					security: [{ bearerAuth: [] }],
					summary: "My Improvement Plans",
					description: "The caller's own plans. Drafts are excluded, and a `status=Draft` query cannot ask its way past that.",
					parameters: [
						{ in: "query", name: "status", schema: { type: "string", enum: ["Active", "Completed", "Cancelled"] } },
						{ in: "query", name: "outcome", schema: { type: "string", enum: ["Successful", "Extended", "Unsuccessful"] } },
						{ in: "query", name: "search", schema: { type: "string" } },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 20, maximum: 200 } }
					],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/pip/acknowledge": {
				post: {
					tags: ["Performance - PIP"],
					security: [{ bearerAuth: [] }],
					summary: "Acknowledge My Plan",
					description: "The subject confirms the plan was discussed with them. NOT an approval — a PIP cannot be refused — but a plan the employee never saw is the version that falls apart later. The only write an employee may make on their own plan.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: { pipId: { type: "string" }, employeeComment: { type: "string" } },
									required: ["pipId"]
								}
							}
						}
					},
					responses: { 200: { description: "Acknowledged" }, 400: { description: "Plan is not Active" }, 403: { description: "Only the employee the plan is about can acknowledge it" } }
				}
			},
			"/api/v1/pip/my-team": {
				get: {
					tags: ["Performance - PIP"],
					security: [{ bearerAuth: [] }],
					summary: "My Team's Improvement Plans",
					description: "Resolved team scope (resolveManagedEmployeeIDs) — no org filter, so cross-org and matrix reports are included.",
					parameters: [
						{ in: "query", name: "status", schema: { type: "string", enum: ["Draft", "Active", "Completed", "Cancelled"] } },
						{ in: "query", name: "endingWithinDays", schema: { type: "integer" }, description: "Active plans ending within N days" },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 20, maximum: 200 } }
					],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/pip/all": {
				get: {
					tags: ["Performance - PIP"],
					security: [{ bearerAuth: [] }],
					summary: "All Improvement Plans (HR)",
					description: "HR/Admin, org-scoped, paginated and searchable.",
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "status", schema: { type: "string", enum: ["Draft", "Active", "Completed", "Cancelled"] } },
						{ in: "query", name: "outcome", schema: { type: "string", enum: ["Successful", "Extended", "Unsuccessful"] } },
						{ in: "query", name: "employeeId", schema: { type: "string" } },
						{ in: "query", name: "endingWithinDays", schema: { type: "integer" } },
						{ in: "query", name: "search", schema: { type: "string" } },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 20, maximum: 200 } }
					],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/pip/reports/summary": {
				get: {
					tags: ["Performance - PIP"],
					security: [{ bearerAuth: [] }],
					summary: "Improvement Plan Summary",
					description: "Counts by status and outcome, plus how many are ending within 7 days or still unacknowledged.",
					parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/pip/one/{id}": {
				get: {
					tags: ["Performance - PIP"],
					security: [{ bearerAuth: [] }],
					summary: "One Improvement Plan",
					description: "Subject, their manager, or HR in scope. The subject is refused on a Draft.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" }, 403: { description: "Not authorized, or the plan is still a Draft" }, 404: { description: "Not found" } }
				}
			},
			"/api/v1/pip/save": {
				post: {
					tags: ["Performance - PIP"],
					security: [{ bearerAuth: [] }],
					summary: "Create Or Update A Plan",
					description: "Single upsert — `id` present updates, absent creates. One open (Draft or Active) plan per employee at a time: two concurrent plans make \"did they pass?\" unanswerable. Opens as a Draft unless `status: \"Active\"` is passed. `hrRemark` is ignored unless the caller is HR/Admin.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										id: { type: "string", description: "Present = update, absent = create" },
										employeeID: { type: "string", description: "Required on create" },
										managerID: { type: "string", description: "Defaults to the employee's reporting (then matrix) manager" },
										appraisalID: { type: "string", nullable: true },
										appraisalCycleID: { type: "string", nullable: true },
										title: { type: "string" },
										reason: { type: "string" },
										startDate: { type: "string", format: "date" },
										endDate: { type: "string", format: "date" },
										status: { type: "string", enum: ["Draft", "Active"], description: "Use /close to complete or cancel" },
										hrRemark: { type: "string", description: "HR/Admin only" },
										objectives: {
											type: "array",
											description: "At least one is required — a plan with nothing to achieve cannot be judged met or not.",
											items: {
												type: "object",
												properties: {
													title: { type: "string" },
													description: { type: "string" },
													successCriteria: { type: "string", description: "How the objective will objectively be judged met" },
													targetDate: { type: "string", format: "date" }
												},
												required: ["title"]
											}
										}
									}
								}
							}
						}
					},
					responses: { 200: { description: "Updated" }, 201: { description: "Created" }, 400: { description: "Dates out of order, no objectives, or an open plan already exists" }, 403: { description: "Not authorized, or module disabled" } }
				}
			},
			"/api/v1/pip/check-in": {
				post: {
					tags: ["Performance - PIP"],
					security: [{ bearerAuth: [] }],
					summary: "Record A Check-in",
					description: "Active plans only. Notes are required — an empty entry is not evidence of a conversation.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										pipId: { type: "string" },
										notes: { type: "string" },
										onTrack: { type: "boolean", nullable: true },
										date: { type: "string", format: "date" }
									},
									required: ["pipId", "notes"]
								}
							}
						}
					},
					responses: { 200: { description: "Recorded" }, 400: { description: "Plan is not Active, or notes are empty" }, 403: { description: "Not authorized" } }
				}
			},
			"/api/v1/pip/update-objective": {
				post: {
					tags: ["Performance - PIP"],
					security: [{ bearerAuth: [] }],
					summary: "Update One Objective",
					description: "Addressed by INDEX, not subdocument id: /save rewrites the objectives array wholesale, so a subdocument id is not stable across an edit — the index is what the UI is showing.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										pipId: { type: "string" },
										objectiveIndex: { type: "integer" },
										status: { type: "string", enum: ["Not-Started", "In-Progress", "Achieved", "Not-Achieved"] },
										progress: { type: "number", minimum: 0, maximum: 100 },
										remark: { type: "string" }
									},
									required: ["pipId", "objectiveIndex"]
								}
							}
						}
					},
					responses: { 200: { description: "Updated" }, 400: { description: "Plan is not Active, index out of range, or value out of range" }, 403: { description: "Not authorized" } }
				}
			},
			"/api/v1/pip/close": {
				post: {
					tags: ["Performance - PIP"],
					security: [{ bearerAuth: [] }],
					summary: "Close A Plan",
					description: "Records the outcome and completes the plan, or cancels it with `cancel: true`. Final — the plan becomes read-only. Choose Extended when giving more time; that keeps this plan's record and lets a new one be opened.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										pipId: { type: "string" },
										outcome: { type: "string", enum: ["Successful", "Extended", "Unsuccessful"], description: "Required unless cancelling" },
										outcomeRemark: { type: "string" },
										cancel: { type: "boolean", description: "Withdraw the plan instead of completing it" }
									},
									required: ["pipId"]
								}
							}
						}
					},
					responses: { 200: { description: "Closed" }, 400: { description: "Already closed, or no outcome given" }, 403: { description: "Not authorized" } }
				}
			},
			"/api/v1/pip/delete/{id}": {
				delete: {
					tags: ["Performance - PIP"],
					security: [{ bearerAuth: [] }],
					summary: "Delete A Draft Plan",
					description: "Drafts only. Once a plan has been Active the employee has seen it and it is part of the record — cancel it instead, which keeps the trail and says why.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" }, 400: { description: "Only a Draft can be deleted" }, 403: { description: "Not authorized" } }
				}
			},
			/* ================= ENGAGEMENT: RECOGNITION WALL (§5f) ================= */
			// Every employee-facing route needs NO permission at all: recognition only some
			// employees may give is not recognition. Each is hard-scoped to req.ORGID / req.EMid.
			// HR moderation and reporting reuse APPRAISAL_VIEW / APPRAISAL_MANAGE.
			"/api/v1/kudos/wall": {
				get: {
					tags: ["Engagement - Recognition"],
					security: [{ bearerAuth: [] }],
					summary: "The Recognition Wall",
					description: "The caller's OWN organization's feed, hidden posts excluded. Deliberately not the org-tree scope used elsewhere in this module — a wall is a social space, and a parent-company employee reading every subsidiary's in-jokes is not the feature.",
					parameters: [
						{ in: "query", name: "value", schema: { type: "string" }, description: "Company value tag" },
						{ in: "query", name: "fromId", schema: { type: "string" } },
						{ in: "query", name: "toId", schema: { type: "string" } },
						{ in: "query", name: "from", schema: { type: "string", format: "date" } },
						{ in: "query", name: "to", schema: { type: "string", format: "date" } },
						{ in: "query", name: "search", schema: { type: "string" } },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 20, maximum: 100 } }
					],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/kudos/my": {
				get: {
					tags: ["Engagement - Recognition"],
					security: [{ bearerAuth: [] }],
					summary: "Kudos I Received",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/kudos/given": {
				get: {
					tags: ["Engagement - Recognition"],
					security: [{ bearerAuth: [] }],
					summary: "Kudos I Gave",
					description: "Includes the caller's OWN hidden posts, with the moderation reason — a post that silently vanishes for its author is worse than one that says why.",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/kudos/values": {
				get: {
					tags: ["Engagement - Recognition"],
					security: [{ bearerAuth: [] }],
					summary: "Company Values In Use",
					description: "The distinct value tags this org has already used. This is what replaces both a hardcoded value list and a per-org configuration screen — the vocabulary self-organizes from actual use.",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/kudos/save": {
				post: {
					tags: ["Engagement - Recognition"],
					security: [{ bearerAuth: [] }],
					summary: "Give Or Edit Kudos",
					description: "Single upsert — `id` present edits your own post, absent creates. Recipients are NOT editable: changing who a kudos was for after people have reacted rewrites what they endorsed. Self-recognition is refused, as are recipients outside your organization or not Active.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										id: { type: "string", description: "Present = edit your own post" },
										toIDs: { type: "array", items: { type: "string" }, description: "1–20 recipients; required on create" },
										message: { type: "string", maxLength: 2000 },
										value: { type: "string", description: "Free-text company value tag" }
									},
									required: ["message"]
								}
							}
						}
					},
					responses: { 200: { description: "Updated" }, 201: { description: "Posted" }, 400: { description: "Empty message, self-recognition, or an invalid recipient" }, 403: { description: "Not your post, or module disabled" } }
				}
			},
			"/api/v1/kudos/react": {
				post: {
					tags: ["Engagement - Recognition"],
					security: [{ bearerAuth: [] }],
					summary: "React To A Post",
					description: "TOGGLES. The same type again removes it; a different type replaces it. One person, at most one reaction. Returns `removed: true` with no document when the reaction was cleared.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										kudosId: { type: "string" },
										type: { type: "string", enum: ["clap", "celebrate", "heart", "strong", "star"] }
									},
									required: ["kudosId", "type"]
								}
							}
						}
					},
					responses: { 200: { description: "Reacted or removed" }, 400: { description: "Unknown reaction, or the post is hidden" }, 403: { description: "Not your organization's wall" } }
				}
			},
			"/api/v1/kudos/delete/{id}": {
				delete: {
					tags: ["Engagement - Recognition"],
					security: [{ bearerAuth: [] }],
					summary: "Delete My Own Post",
					description: "Author only. HR does not delete here — they hide, which keeps the record.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Removed" }, 403: { description: "Not your post" } }
				}
			},
			"/api/v1/kudos/all": {
				get: {
					tags: ["Engagement - Recognition"],
					security: [{ bearerAuth: [] }],
					summary: "All Kudos (HR)",
					description: "HR/Admin across their org scope, INCLUDING hidden posts, for moderation.",
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "hidden", schema: { type: "string", enum: ["true", "false"] } },
						{ in: "query", name: "search", schema: { type: "string" } },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 20, maximum: 100 } }
					],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/kudos/reports/summary": {
				get: {
					tags: ["Engagement - Recognition"],
					security: [{ bearerAuth: [] }],
					summary: "Recognition Summary",
					description: "Top receivers and givers, most-recognised values, and `neverRecognised` — the last is the point: the useful signal from a wall is not the leaderboard, it is who the wall has never mentioned.",
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "from", schema: { type: "string", format: "date" } },
						{ in: "query", name: "to", schema: { type: "string", format: "date" } }
					],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/kudos/moderate": {
				post: {
					tags: ["Engagement - Recognition"],
					security: [{ bearerAuth: [] }],
					summary: "Hide Or Restore A Post (HR)",
					description: "Hides rather than deletes: a moderation decision that erases the evidence of itself is not auditable, and the author is shown the reason on their own /given list. A reason is required when hiding.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										kudosId: { type: "string" },
										hidden: { type: "boolean", default: true },
										reason: { type: "string", description: "Required when hiding; shown to the author" }
									},
									required: ["kudosId"]
								}
							}
						}
					},
					responses: { 200: { description: "Hidden or restored" }, 400: { description: "No reason given" }, 403: { description: "Outside your organization scope" } }
				}
			},

			/* ================= ENGAGEMENT: PULSE SURVEYS / eNPS (§5g) ================= */
			// ANONYMITY: PulseResponse always records employeeID (that is what prevents one
			// person answering fifty times), but for an anonymous survey NO endpoint projects it,
			// results are aggregated only, and results are withheld entirely below 3 responses.
			// An anonymous response is also not written to the audit log at all — logAction
			// derives the actor from `req` and its overrides use `??`, so a non-attributable
			// audit row cannot be written through it.
			"/api/v1/pulse-survey/my-pending": {
				get: {
					tags: ["Engagement - Pulse"],
					security: [{ bearerAuth: [] }],
					summary: "Surveys Addressed To Me",
					description: "Active surveys whose audience includes the caller. Already-answered ones come back too, flagged, so the page can show \"done\" rather than an empty list that looks broken.",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/pulse-survey/respond": {
				post: {
					tags: ["Engagement - Pulse"],
					security: [{ bearerAuth: [] }],
					summary: "Submit My Answers",
					description: "Once per person, enforced by a unique index as well as a pre-check — the check gives a readable message, the index is what holds under a double-click. Each answer is validated against its question type and `required` flag.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										surveyId: { type: "string" },
										answers: {
											type: "array",
											items: {
												type: "object",
												properties: {
													questionIndex: { type: "integer" },
													value: { type: "number", description: "Rating 1–5 or Scale 0–10" },
													boolValue: { type: "boolean", description: "YesNo questions" },
													text: { type: "string" }
												},
												required: ["questionIndex"]
											}
										}
									},
									required: ["surveyId", "answers"]
								}
							}
						}
					},
					responses: { 201: { description: "Recorded" }, 400: { description: "Already answered, survey closed, or an answer out of range" }, 403: { description: "This survey was not sent to you" } }
				}
			},
			"/api/v1/pulse-survey/all": {
				get: {
					tags: ["Engagement - Pulse"],
					security: [{ bearerAuth: [] }],
					summary: "All Surveys (HR)",
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "status", schema: { type: "string", enum: ["Draft", "Active", "Closed"] } },
						{ in: "query", name: "search", schema: { type: "string" } },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 20, maximum: 100 } }
					],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/pulse-survey/save": {
				post: {
					tags: ["Engagement - Pulse"],
					security: [{ bearerAuth: [] }],
					summary: "Create Or Update A Survey",
					description: "Single upsert. On an ACTIVE survey only title, description and dates may change — questions, eNPS mode, audience and anonymity are frozen, because changing any of them silently re-labels answers already given.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										id: { type: "string" },
										organizationID: { type: "string", description: "Required for an Admin token, which has no ORGID" },
										title: { type: "string" },
										description: { type: "string" },
										isENPS: { type: "boolean", description: "Prepends the standard 0–10 question at activation" },
										anonymous: { type: "boolean", default: true },
										startDate: { type: "string", format: "date" },
										endDate: { type: "string", format: "date" },
										departments: { type: "array", items: { type: "string" }, description: "Empty = everyone" },
										designations: { type: "array", items: { type: "string" }, description: "Empty = everyone" },
										questions: {
											type: "array",
											description: "Max 15. An eNPS survey is valid with none of its own.",
											items: {
												type: "object",
												properties: {
													text: { type: "string" },
													type: { type: "string", enum: ["Rating", "Scale", "YesNo", "Text"] },
													required: { type: "boolean", default: true }
												},
												required: ["text"]
											}
										}
									},
									required: ["title"]
								}
							}
						}
					},
					responses: { 200: { description: "Updated" }, 201: { description: "Created as a Draft" }, 400: { description: "Frozen field changed on an active survey, or invalid questions" }, 403: { description: "Outside your scope, or module disabled" } }
				}
			},
			"/api/v1/pulse-survey/activate/{id}": {
				post: {
					tags: ["Engagement - Pulse"],
					security: [{ bearerAuth: [] }],
					summary: "Open A Survey For Responses",
					description: "Freezes the audience size so the response rate has a stable denominator, and prepends the standard eNPS question when the survey is in eNPS mode.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Live" }, 400: { description: "Not a Draft, or no questions" }, 403: { description: "Outside your scope" } }
				}
			},
			"/api/v1/pulse-survey/close/{id}": {
				post: {
					tags: ["Engagement - Pulse"],
					security: [{ bearerAuth: [] }],
					summary: "Stop Accepting Responses",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Closed" }, 400: { description: "Not active" }, 403: { description: "Outside your scope" } }
				}
			},
			"/api/v1/pulse-survey/delete/{id}": {
				delete: {
					tags: ["Engagement - Pulse"],
					security: [{ bearerAuth: [] }],
					summary: "Delete A Draft Survey",
					description: "Drafts only — an active or closed survey holds real responses.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" }, 400: { description: "Not a Draft" }, 403: { description: "Outside your scope" } }
				}
			},
			"/api/v1/pulse-survey/results/{id}": {
				get: {
					tags: ["Engagement - Pulse"],
					security: [{ bearerAuth: [] }],
					summary: "Aggregated Results",
					description: "Aggregated per question, never per respondent, and employeeID is never projected. For an ANONYMOUS survey the whole content is withheld below 3 responses (`contentWithheld: true`) — with one or two answers, \"the anonymous results\" and a small team are the same thing. Carries a real eNPS score (% promoters − % detractors) when the survey is in eNPS mode.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" }, 403: { description: "Outside your scope" }, 404: { description: "Not found" } }
				}
			},
			"/api/v1/appraisal/reports/peer-review-status": {
				get: {
					tags: ["Appraisal - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "360° Review Completion",
					description: "Per subject: how many reviewers were nominated, answered, or declined, and who they are. HR-only, so reviewer names are always included.",
					parameters: [
						{ in: "query", name: "cycleId", required: true, schema: { type: "string" } },
						{ in: "query", name: "organizationID", schema: { type: "string" } }
					],
					responses: { 200: { description: "OK" }, 400: { description: "cycleId is required" } }
				}
			},

			/* ================= ORGANIZATION MANAGEMENT ROUTES ================= */
			"/api/v1/admin/organization/all": {
				get: {
					tags: ["Admin - Organization"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Organizations",
					description: "Returns all organizations and their hierarchies. Non-Admins see only their allowed branch.",
					responses: { 200: { description: "OK", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, data: { type: "array", items: { $ref: "#/components/schemas/Organization" } } } } } } } }
				}
			},
			"/api/v1/admin/organization/update/{organizationID}": {
				patch: {
					tags: ["Admin - Organization"],
					security: [{ bearerAuth: [] }],
					summary: "Update Organization",
					parameters: [{ in: "path", name: "organizationID", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/CreateOrganizationPayload" } } } },
					responses: { 200: { description: "Updated" } }
				}
			},
			"/api/v1/admin/organization/reverse-geocode": {
				post: {
					tags: ["Admin - Organization"],
					security: [{ bearerAuth: [] }],
					summary: "Reverse Geocode Coordinates",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { lat: { type: "number" }, lng: { type: "number" } } } } } },
					responses: { 200: { description: "Address string" } }
				}
			},
			"/api/v1/admin/organization/sync-hierarchy": {
				post: {
					tags: ["Admin - Organization"],
					security: [{ bearerAuth: [] }],
					summary: "Sync Organization Hierarchy",
					description: "Rebuilds the hierarchy table from current parent-child references.",
					responses: { 200: { description: "Synced" } }
				}
			},

			/* ================= HR MANAGEMENT ROUTES ================= */
			"/api/v1/admin/hr/all": {
				get: {
					tags: ["Admin - HR"],
					security: [{ bearerAuth: [] }],
					summary: "Get All HR Users",
					parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }],
					responses: { 200: { description: "OK", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, data: { type: "array", items: { $ref: "#/components/schemas/HR" } } } } } } } }
				}
			},
			"/api/v1/admin/hr/update": {
				patch: {
					tags: ["Admin - HR"],
					security: [{ bearerAuth: [] }],
					summary: "Update HR User",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/UpdateHRPayload" } } } },
					responses: { 200: { description: "Updated" } }
				}
			},
			"/api/v1/admin/hr/reset-password": {
				post: {
					tags: ["Admin - HR"],
					security: [{ bearerAuth: [] }],
					summary: "Reset HR Password",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/ResetPasswordAdminPayload" } } } },
					responses: { 200: { description: "Reset successfully" } }
				}
			},
			"/api/v1/admin/hr/link-organization": {
				post: {
					tags: ["Admin - HR"],
					security: [{ bearerAuth: [] }],
					summary: "Link HR to Organization",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { hrID: { type: "string" }, organizationID: { type: "string" } } } } } },
					responses: { 200: { description: "Linked" } }
				}
			},
			"/api/v1/admin/hr/unlink-organization": {
				post: {
					tags: ["Admin - HR"],
					security: [{ bearerAuth: [] }],
					summary: "Unlink HR from Organization",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { hrID: { type: "string" } } } } } },
					responses: { 200: { description: "Unlinked" } }
				}
			},

			/* ================= ADMIN - EMPLOYEE MANAGEMENT ROUTES ================= */
			"/api/v1/admin/employee/all": {
				get: {
					tags: ["Admin - Employee"],
					security: [{ bearerAuth: [] }],
					deprecated: true,
					description: "Deprecated — the frontend now calls GET /api/v1/employee/all, which re-exports this exact handler (Admin.controller.js HandleGetAllEmployees). Kept live and undeleted for any client still on this URL — see Docs/API_ARCHITECTURE.md §10.",
					summary: "Get All Employees (Admin View)",
					parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/admin/employee/create": {
				post: {
					tags: ["Admin - Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Create New Employee (Admin)",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Employee" } } } },
					responses: { 201: { description: "Created" } }
				}
			},
			"/api/v1/admin/employee/update": {
				patch: {
					tags: ["Admin - Employee"],
					security: [{ bearerAuth: [] }],
					deprecated: true,
					description: "Deprecated — the frontend now calls PATCH /api/v1/employee/update-employee, which was made a true superset of this handler (organizationID mutability for Admin, cross-org approval gating, active-duplicate checks, manager-orphan cleanup). See API_DEDUPLICATION_PLAN.md §3c.",
					summary: "Update Employee Details (Admin)",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { employeeID: { type: "string" } } } } } },
					responses: { 200: { description: "Updated" } }
				}
			},
			"/api/v1/admin/employee/reset-password": {
				post: {
					tags: ["Admin - Employee"],
					security: [{ bearerAuth: [] }],
					deprecated: true,
					description: "Deprecated — the frontend now calls POST /api/v1/employee/reset-password, which accepts both body spellings. This is the duplicate key that WINS at runtime over the \"Admin - Employee Management\" entry earlier in this file; both are annotated.",
					summary: "Reset Employee Password (Admin)",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/ResetPasswordAdminPayload" } } } },
					responses: { 200: { description: "Reset successfully" } }
				}
			},
			"/api/v1/admin/employee/transfer/reverse": {
				post: {
					tags: ["Admin - Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Reverse Employee Transfer",
					description: "Reverts the last transfer of an employee back to the previous organization.",
					requestBody: { content: { "application/json": { schema: { type: "object", required: ["employeeID"], properties: { employeeID: { type: "string" } } } } } },
					responses: { 200: { description: "Transfer reversed" }, 404: { description: "No transfer history found" } }
				}
			},
			"/api/v1/admin/employee/transfer-history": {
				get: {
					tags: ["Admin - Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Get Employee Transfer History",
					description: "Returns all past transfer records for an employee.",
					parameters: [{ in: "query", name: "employeeID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Transfer history list" } }
				}
			},
			"/api/v1/admin/employee/transfer-preview": {
				get: {
					tags: ["Admin - Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Preview Employee Transfer Impact",
					description: "Returns a pro-rata salary preview and other impact details before confirming a transfer.",
					parameters: [
						{ in: "query", name: "employeeID", required: true, schema: { type: "string" } },
						{ in: "query", name: "newOrganizationID", required: true, schema: { type: "string" } }
					],
					responses: { 200: { description: "Transfer impact preview" } }
				}
			},
			"/api/v1/admin/employee/transferable-orgs": {
				get: {
					tags: ["Admin - Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Get Transferable Organizations for an Employee",
					description: "Returns the list of organizations to which the employee can be transferred.",
					parameters: [{ in: "query", name: "employeeID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "List of transferable organizations" } }
				}
			},
			"/api/v1/admin/employee/matrix-manager-candidates": {
				get: {
					tags: ["Admin - Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Get Matrix Manager Candidates",
					description: "Returns employees eligible to be assigned as matrix (dotted-line) managers.",
					parameters: [{ in: "query", name: "employeeID", schema: { type: "string" } }],
					responses: { 200: { description: "Matrix manager candidate list" } }
				}
			},
			"/api/v1/admin/employee/bulk-assign-managers": {
				post: {
					tags: ["Admin - Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Assign Managers to Employees",
					description: "Assigns reporting managers and/or matrix managers to multiple employees in one call.",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { assignments: { type: "array", items: { type: "object", properties: { employeeID: { type: "string" }, managerID: { type: "string" }, matrixManagerID: { type: "string" } } } } } } } } },
					responses: { 200: { description: "Managers assigned" } }
				}
			},
			"/api/v1/admin/employee/{employeeID}/subordinates-count": {
				get: {
					tags: ["Admin - Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Get Subordinate Count for an Employee",
					description: "Preview how many people (primary + matrix reports) would be orphaned if this employee's status changes to Inactive/Suspend/Block.",
					parameters: [{ in: "path", name: "employeeID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Subordinate count + sample" } }
				}
			},
			"/api/v1/admin/bulk-create": {
				post: {
					tags: ["Admin - Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Create Employees",
					responses: { 201: { description: "Created" } }
				}
			},
			"/api/v1/admin/employee/bulk-create": {
				post: {
					tags: ["Admin - Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Create Employees",
					responses: { 201: { description: "Created" } }
				}
			},
			"/api/v1/employee/bulk-weekly-off": {
				patch: {
					tags: ["Admin - Employee"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Update Weekly Offs (Admin)",
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/BulkUpdateWeeklyOffsPayload" } } } },
					responses: { 200: { description: "Updated" } }
				}
			},

			/* ================= ADMIN - DEPARTMENT & DESIGNATION ROUTES ================= */
			"/api/v1/admin/designation/all": {
				get: {
					tags: ["Admin - Designation"],
					security: [{ bearerAuth: [] }],
					deprecated: true,
					description: "Deprecated — the frontend now calls GET /api/v1/designation/all, which had this route's organizationID descendant/ancestor rollup ported into it (the shared handler previously ignored the param outright for an Admin token).",
					summary: "Get All Designations",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/admin/designation/create": {
				post: {
					tags: ["Admin - Designation"],
					security: [{ bearerAuth: [] }],
					deprecated: true,
					description: "Deprecated — the frontend now calls POST /api/v1/designation/create-designation. Duplicate key that wins at runtime over the \"Admin - Designations\" entry earlier in this file; both annotated.",
					summary: "Create Designation",
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { name: { type: "string" }, organizationID: { type: "string" } } } } } },
					responses: { 201: { description: "Created" } }
				}
			},

			/* ================= ADMIN - REPORTING ROUTES ================= */
			"/api/v1/admin/salary/all": {
				get: {
					tags: ["Admin - Reports"],
					security: [{ bearerAuth: [] }],
					deprecated: true,
					summary: "Get All Salary Records",
					description: "Deprecated — the Admin frontend now calls GET /api/v1/salary/all. Kept mounted for any mobile build still calling this URL directly.",
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "month", schema: { type: "integer" } },
						{ in: "query", name: "year", schema: { type: "integer" } }
					],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/admin/cross-org-kpis": {
				get: {
					tags: ["Admin - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Get Cross-Organization KPIs",
					description: "Returns aggregated KPIs across all organizations in the hierarchy accessible to the admin.",
					parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }],
					responses: { 200: { description: "Cross-org KPI data" } }
				}
			},
			"/api/v1/admin/cross-org-approvals": {
				get: {
					tags: ["Admin - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Cross-Org Approvals",
					description: "Returns pending and resolved cross-organization approval requests.",
					parameters: [
						{ in: "query", name: "status", schema: { type: "string", enum: ["pending", "approved", "rejected"] } },
						{ in: "query", name: "organizationID", schema: { type: "string" } }
					],
					responses: { 200: { description: "Cross-org approval list" } }
				}
			},
			"/api/v1/admin/cross-org-approvals/{id}": {
				patch: {
					tags: ["Admin - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Review a Cross-Org Approval Request",
					description: "Approve or reject a specific cross-organization approval request.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object", required: ["action"], properties: { action: { type: "string", enum: ["approve", "reject"] }, remarks: { type: "string" } } } } } },
					responses: { 200: { description: "Approval reviewed" }, 404: { description: "Approval not found" } }
				}
			},
			"/api/v1/admin/reporting-graph": {
				get: {
					tags: ["Admin - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Get Reporting Hierarchy Graph",
					description: "Returns the full manager→subordinate reporting graph for an organization.",
					parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }],
					responses: { 200: { description: "Reporting graph nodes and edges" } }
				}
			},

			/* ================= ADMIN - BULK IMPORT ROUTES ================= */

			/* ================= LOAN MANAGEMENT ROUTES ================= */
			"/api/v1/loan/create": {
				post: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Create Loan for an Employee (HR / Admin)",
					description: "Creates a loan on behalf of an employee. Automatically generates an amortization schedule. Supports backdated loans via `paidInstallments`.",
					requestBody: {
						required: true,
						content: { "application/json": { schema: { $ref: "#/components/schemas/CreateLoanPayload" } } }
					},
					responses: {
						201: { description: "Loan created", content: { "application/json": { schema: { $ref: "#/components/schemas/LoanResponse" } } } },
						400: { description: "Missing required fields" },
						403: { description: "Employee not active or not in authorized org hierarchy" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/loan/all": {
				get: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Loans (HR / Admin)",
					description: "Admin sees all loans system-wide. HR sees only loans for employees in their org hierarchy (active employees only).",
					responses: {
						200: {
							description: "List of loans",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											data: { type: "array", items: { $ref: "#/components/schemas/LoanResponse" } }
										}
									}
								}
							}
						},
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/loan/approve/{id}": {
				patch: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Approve a Loan (HR / Admin)",
					description: "Approves a loan. HR/Admin can optionally override the approved amount, tenure, startDate, and recoveryStart. If a Manager calls this (via team-loan route), the loan moves to 'Under Review'.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Loan ID" }],
					requestBody: {
						content: { "application/json": { schema: { $ref: "#/components/schemas/ApproveLoanPayload" } } }
					},
					responses: {
						200: { description: "Loan approved or forwarded for HR review", content: { "application/json": { schema: { $ref: "#/components/schemas/LoanResponse" } } } },
						403: { description: "Not authorized" },
						404: { description: "Loan not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/loan/reject/{id}": {
				patch: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Reject a Loan (HR / Admin)",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Loan ID" }],
					requestBody: {
						required: true,
						content: { "application/json": { schema: { $ref: "#/components/schemas/RejectLoanPayload" } } }
					},
					responses: {
						200: { description: "Loan rejected" },
						403: { description: "Not authorized" },
						404: { description: "Loan not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/loan/delete/{id}": {
				delete: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Delete a Loan (HR / Admin) — Only allowed when status is Pending",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Loan ID" }],
					responses: {
						200: { description: "Loan deleted" },
						400: { description: "Only pending loans can be deleted" },
						404: { description: "Loan not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/loan/update/{id}": {
				patch: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Update Loan Details (Admin / HR-Admin)",
					description: "Edits loanAmount, tenureMonths, startDate, description, or paidInstallments. Automatically recalculates EMI and regenerates the repayment schedule.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Loan ID" }],
					requestBody: {
						required: true,
						content: { "application/json": { schema: { $ref: "#/components/schemas/UpdateLoanPayload" } } }
					},
					responses: {
						200: { description: "Loan updated", content: { "application/json": { schema: { $ref: "#/components/schemas/LoanResponse" } } } },
						404: { description: "Loan not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/loan/skip-emi/{id}": {
				patch: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Skip an EMI for a Specific Month (Admin / HR-Admin)",
					description: "Marks the specified month's EMI as Skipped (zero deduction) and shifts all subsequent scheduled entries by one month, appending a new final entry if needed.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Loan ID" }],
					requestBody: {
						required: true,
						content: { "application/json": { schema: { $ref: "#/components/schemas/SkipEMIPayload" } } }
					},
					responses: {
						200: { description: "EMI skipped and schedule updated", content: { "application/json": { schema: { $ref: "#/components/schemas/LoanResponse" } } } },
						400: { description: "Month not found, already paid, or no schedule" },
						404: { description: "Loan not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/loan/mark-paid/{id}": {
				patch: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Mark an EMI as Paid Manually (Admin / HR-Admin)",
					description: "Manually marks a scheduled or pre-configured EMI entry as Paid and updates loan totals (paidAmount, remainingBalance, paidInstallments). Uses totalDeducted if set (from partial/extra recovery).",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Loan ID" }],
					requestBody: {
						required: true,
						content: { "application/json": { schema: { $ref: "#/components/schemas/MarkEMIPaidPayload" } } }
					},
					responses: {
						200: { description: "EMI marked as paid", content: { "application/json": { schema: { $ref: "#/components/schemas/LoanResponse" } } } },
						400: { description: "Month not found or EMI already paid" },
						404: { description: "Loan not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/loan/toggle-pause/{id}": {
				patch: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Toggle Loan Pause / Resume (Admin / HR-Admin)",
					description: "Toggles the `isPaused` flag on the loan. When paused, salary calculation skips EMI deduction for that month.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Loan ID" }],
					responses: {
						200: { description: "Loan paused or resumed", content: { "application/json": { schema: { $ref: "#/components/schemas/LoanResponse" } } } },
						404: { description: "Loan not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/loan/extra-recovery/{id}": {
				patch: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Apply Extra Recovery for a Month (Admin / HR-Admin)",
					description: "Deducts extra amount on top of the scheduled EMI in a given month. Mode controls how the extra is applied: reduce_tenure (fewer remaining months), reduce_emi (lower EMIs), or credit_next_month (offset subsequent EMIs).",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Loan ID" }],
					requestBody: {
						required: true,
						content: { "application/json": { schema: { $ref: "#/components/schemas/ExtraRecoveryPayload" } } }
					},
					responses: {
						200: { description: "Extra recovery applied", content: { "application/json": { schema: { $ref: "#/components/schemas/LoanResponse" } } } },
						400: { description: "Invalid month, already paid/skipped, or deduction already configured" },
						404: { description: "Loan not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/loan/partial-emi/{id}": {
				patch: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Apply Partial EMI for a Month (Admin / HR-Admin)",
					description: "Deducts less than the scheduled EMI in a given month and defers the deficit per the chosen mode: next_month, selected_month, or spread_equally across all future months.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Loan ID" }],
					requestBody: {
						required: true,
						content: { "application/json": { schema: { $ref: "#/components/schemas/PartialEMIPayload" } } }
					},
					responses: {
						200: { description: "Partial EMI applied and schedule updated", content: { "application/json": { schema: { $ref: "#/components/schemas/LoanResponse" } } } },
						400: { description: "Invalid month, mode, or partial amount >= scheduled EMI" },
						404: { description: "Loan not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/loan/disburse/{id}": {
				patch: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Disburse a Loan (Admin / HR-Admin)",
					description: "Marks an Approved loan as Disbursed — records the actually disbursed amount and disbursement date and updates loan status to 'Disbursed'.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Loan ID" }],
					requestBody: {
						content: { "application/json": { schema: { $ref: "#/components/schemas/DisburseLoanPayload" } } }
					},
					responses: {
						200: { description: "Loan disbursed", content: { "application/json": { schema: { $ref: "#/components/schemas/LoanResponse" } } } },
						400: { description: "Only Approved loans can be disbursed" },
						404: { description: "Loan not found" },
						500: { description: "Server error" }
					}
				}
			},

			/* ---- Employee / Manager Loan Routes ---- */
			"/api/v1/loan/my-loans": {
				get: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Get My Loans (Employee)",
					description: "Returns all loans belonging to the authenticated employee, sorted latest first.",
					responses: {
						200: {
							description: "List of employee's own loans",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											data: { type: "array", items: { $ref: "#/components/schemas/LoanResponse" } }
										}
									}
								}
							}
						},
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/loan/apply": {
				post: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Self-Apply for a Loan (Employee / Manager)",
					description: "Allows an employee or manager to submit a loan application. The loan is created in Pending status and must be approved by HR/Admin.",
					requestBody: {
						required: true,
						content: { "application/json": { schema: { $ref: "#/components/schemas/ApplyLoanPayload" } } }
					},
					responses: {
						201: { description: "Loan application submitted", content: { "application/json": { schema: { $ref: "#/components/schemas/LoanResponse" } } } },
						400: { description: "Missing required fields" },
						403: { description: "Employee not active" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/loan/team-loans": {
				get: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Get Team Loans (Manager)",
					description: "Returns the manager's own loans plus the loans of all active direct reports.",
					responses: {
						200: {
							description: "Team loans",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											data: { type: "array", items: { $ref: "#/components/schemas/LoanResponse" } },
											teamMembers: { type: "array", items: { type: "object", properties: { _id: { type: "string" }, firstname: { type: "string" }, lastname: { type: "string" }, empCode: { type: "string" } } } }
										}
									}
								}
							}
						},
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/loan/team-loan/approve/{id}": {
				patch: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Manager Approve a Team Member's Loan",
					description: "Manager forwards a team member's loan to HR/Admin for final approval. Loan status moves to 'Under Review'. Self-approval is not allowed.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Loan ID" }],
					requestBody: {
						content: { "application/json": { schema: { $ref: "#/components/schemas/ApproveLoanPayload" } } }
					},
					responses: {
						200: { description: "Loan forwarded for HR approval" },
						403: { description: "Not a reporting manager or self-approval attempted" },
						404: { description: "Loan not found" },
						500: { description: "Server error" }
					}
				}
			},

			/* ---- New Loan Endpoints ---- */
			"/api/v1/loan/foreclose/{id}": {
				patch: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Foreclose a Loan (Admin / HR-Admin)",
					description: "Pay off the entire remaining loan balance in one shot. Marks all Scheduled EMIs as Paid, sets remainingBalance to 0, and updates loan status to 'Completed'.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Loan ID" }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["amount", "paymentMode"],
									properties: {
										amount: { type: "number", description: "Foreclosure payment amount", example: 45000 },
										paymentMode: { type: "string", enum: ["Cash", "Bank Transfer", "Cheque", "UPI", "Other"], example: "Bank Transfer" },
										remarks: { type: "string", example: "Full foreclosure by employee request" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Loan foreclosed successfully" },
						400: { description: "Loan is not in Approved or Disbursed status" },
						403: { description: "Not authorized for this organization" },
						404: { description: "Loan not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/loan/eligibility/{employeeId}": {
				get: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Check Loan Eligibility (HR / Admin)",
					description: "Checks whether an employee is eligible for a new loan. Validates: Active status, minimum 3 months since joining (probation), and max 2 active loans simultaneously.",
					parameters: [{ in: "path", name: "employeeId", required: true, schema: { type: "string" }, description: "Employee ID" }],
					responses: {
						200: {
							description: "Eligibility result",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											eligible: { type: "boolean" },
											reasons: { type: "array", items: { type: "string" }, description: "List of reasons if ineligible" },
											activeLoansCount: { type: "number" },
											maxActiveLoans: { type: "number", example: 2 },
											probationPassed: { type: "boolean" },
											joiningDate: { type: "string", format: "date" },
											monthsSinceJoining: { type: "number" }
										}
									}
								}
							}
						},
						404: { description: "Employee not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/loan/statement/{id}": {
				get: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Get Loan Statement (HR / Admin)",
					description: "Returns a detailed loan statement with employee info, repayment schedule, and summary stats (totalPaid, interestPaid, principalPaid, upcomingEMIs, completionPct). Used to generate downloadable PDF.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Loan ID" }],
					responses: {
						200: {
							description: "Loan statement data",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											data: {
												type: "object",
												properties: {
													loan: { type: "object", description: "Full loan document with populated employee and org" },
													summary: {
														type: "object",
														properties: {
															totalPaid: { type: "number" },
															totalInterestPaid: { type: "number" },
															totalPrincipalPaid: { type: "number" },
															remainingBalance: { type: "number" },
															upcomingEMIs: { type: "number" },
															completionPct: { type: "number" }
														}
													}
												}
											}
										}
									}
								}
							}
						},
						404: { description: "Loan not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/loan/cancel/{id}": {
				patch: {
					tags: ["Loans"],
					security: [{ bearerAuth: [] }],
					summary: "Cancel a Loan Application (Employee)",
					description: "Allows an employee to cancel their own pending loan application.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Loan ID" }],
					responses: {
						200: { description: "Loan application cancelled" },
						400: { description: "Only Pending loans can be cancelled" },
						403: { description: "Not authorized to cancel this loan" },
						404: { description: "Loan not found" },
						500: { description: "Server error" }
					}
				}
			},

			/* ---- HR Reports ---- */
			"/api/v1/hr-reports/leave-balance": {
				get: {
					tags: ["HR Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Leave Balance Report",
					description: "Returns current leave balance summary for all employees in the organization.",
					responses: { 200: { description: "Leave balance report data" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/hr-reports/salary-register": {
				get: {
					tags: ["HR Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Salary Register Report",
					description: "Returns salary register for all employees. Supports month/year query params.",
					parameters: [
						{ in: "query", name: "month", schema: { type: "number" }, description: "Month (1-12)" },
						{ in: "query", name: "year", schema: { type: "number" }, description: "Year e.g. 2025" }
					],
					responses: { 200: { description: "Salary register data" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/hr-reports/headcount": {
				get: {
					tags: ["HR Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Headcount Report",
					description: "Returns current headcount breakdown by department, designation, and status.",
					responses: { 200: { description: "Headcount report data" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/hr-reports/joiners-exits": {
				get: {
					tags: ["HR Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Joiners & Exits Report",
					description: "Returns joiners and exits for a given period.",
					parameters: [
						{ in: "query", name: "startDate", schema: { type: "string", format: "date" } },
						{ in: "query", name: "endDate", schema: { type: "string", format: "date" } }
					],
					responses: { 200: { description: "Joiners/exits data" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/hr-reports/holiday-utilization": {
				get: {
					tags: ["HR Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Holiday Utilization Report",
					description: "Returns holiday utilization statistics across the organization.",
					responses: { 200: { description: "Holiday utilization data" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/hr-reports/compoff-report": {
				get: {
					tags: ["HR Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Comp-Off Report",
					description: "Returns compensatory off earned and utilized per employee.",
					responses: { 200: { description: "Comp-off report data" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/hr-reports/leave-utilization": {
				get: {
					tags: ["HR Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Leave Utilization Report",
					description: "Returns leave utilization breakdown by leave type and employee.",
					responses: { 200: { description: "Leave utilization data" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/hr-reports/leave-trend": {
				get: {
					tags: ["HR Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Leave Trend Report",
					description: "Returns month-over-month leave trends across the organization.",
					responses: { 200: { description: "Leave trend data" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/hr-reports/pending-leave-aging": {
				get: {
					tags: ["HR Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Pending Leave Aging Report",
					description: "Returns aging analysis of pending leave requests.",
					responses: { 200: { description: "Pending leave aging data" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/hr-reports/leave-encashment": {
				get: {
					tags: ["HR Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Leave Encashment Report",
					description: "Returns leave encashment details per employee.",
					responses: { 200: { description: "Leave encashment report data" }, 500: { description: "Server error" } }
				}
			},

			/* ---- Attendance Reports ---- */
			"/api/v1/attendance-reports/monthly": {
				get: {
					tags: ["Attendance - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Monthly Attendance Report (HR / Admin / Manager)",
					description: "Returns a full monthly attendance report for all employees in the organization. Supports month and year query parameters.",
					parameters: [
						{ in: "query", name: "month", schema: { type: "number" }, description: "Month (1-12)", example: 3 },
						{ in: "query", name: "year", schema: { type: "number" }, description: "Year", example: 2025 }
					],
					responses: {
						200: { description: "Monthly attendance report" },
						403: { description: "Not authorized" },
						500: { description: "Server error" }
					}
				}
			},

			/* ---- Location Tracking ---- */
			"/api/v1/location-tracking/ping": {
				post: {
					tags: ["Location Tracking"],
					security: [{ bearerAuth: [] }],
					summary: "Submit Location Ping (Employee)",
					description: "Employee submits a real-time location ping (latitude, longitude, timestamp) for live tracking.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["lat", "lng"],
									properties: {
										lat: { type: "number", example: 28.4595 },
										lng: { type: "number", example: 77.0266 },
										accuracy: { type: "number", example: 10 },
										timestamp: { type: "string", format: "date-time" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Location ping recorded" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/location-tracking/live": {
				get: {
					tags: ["Location Tracking"],
					security: [{ bearerAuth: [] }],
					summary: "Get Live (or Historical) Positions (HR / Admin / Manager)",
					description: "Latest position per active live-tracking employee.\n\n- **No params** → today, live (last ping each employee has sent today)\n- **`historicalDate=YYYY-MM-DD`** → last ping each employee sent on that specific date\n- **`startDate=YYYY-MM-DD&endDate=YYYY-MM-DD`** → last ping each employee sent within the range\n\nResponse rows include `employee.organizationID.name` (populated) so dashboards can show the org column without an extra round-trip.",
					parameters: [
						{ in: "query", name: "historicalDate", schema: { type: "string", format: "date" }, description: "Snapshot for a single past date. Ignored if startDate/endDate are also supplied." },
						{ in: "query", name: "startDate", schema: { type: "string", format: "date" }, description: "Range start (inclusive). Requires endDate." },
						{ in: "query", name: "endDate", schema: { type: "string", format: "date" }, description: "Range end (inclusive)." }
					],
					responses: {
						200: { description: "Live (or historical) positions of employees" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/location-tracking/route": {
				get: {
					tags: ["Location Tracking"],
					security: [{ bearerAuth: [] }],
					summary: "Get Employee Route — single date or range (HR / Admin / Manager)",
					description: "All movement pings for one employee, sorted by timestamp ascending.\n\nProvide **either** `date` (single day, backward-compat) **or** `startDate`+`endDate` (multi-day). Frontend can group response by ping.sessionDate to render one polyline per day.",
					parameters: [
						{ in: "query", name: "employeeID", required: true, schema: { type: "string" }, description: "Employee ID" },
						{ in: "query", name: "date", schema: { type: "string", format: "date" }, description: "Single date (backward-compatible)." },
						{ in: "query", name: "startDate", schema: { type: "string", format: "date" }, description: "Range start (inclusive). Use with endDate for multi-day replay." },
						{ in: "query", name: "endDate", schema: { type: "string", format: "date" }, description: "Range end (inclusive)." }
					],
					responses: {
						200: { description: "Employee route data" },
						400: { description: "Missing employeeID or no date/range supplied" },
						404: { description: "Employee not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/location-tracking/mileage-report": {
				get: {
					tags: ["Location Tracking"],
					security: [{ bearerAuth: [] }],
					summary: "GPS-derived mileage/travel-claim report over a date range (HR / Admin / Manager)",
					parameters: [
						{ in: "query", name: "startDate", required: true, schema: { type: "string", format: "date" } },
						{ in: "query", name: "endDate", required: true, schema: { type: "string", format: "date" } },
						{ in: "query", name: "employeeID", schema: { type: "string" }, description: "Omit to report on every live-tracking-enabled employee in scope" },
					],
					responses: { 200: { description: "Mileage report" }, 400: { description: "startDate and endDate are required" } }
				}
			},

			/* ---- Leave (Missing Endpoints) ---- */
			"/api/v1/leave/carry-forward-preview": {
				get: {
					tags: ["Leave - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Preview Year-End Carry-Forward (HR/Admin)",
					description: "Returns a dry-run preview of which employees and leave types will be affected by carry-forward without making any changes.",
					parameters: [
						{ in: "query", name: "year", required: true, schema: { type: "integer" }, description: "Financial year to preview carry-forward for" },
						{ in: "query", name: "organizationID", schema: { type: "string" }, description: "Filter by organization" }
					],
					responses: { 200: { description: "Preview data" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/leave/bulk-update": {
				patch: {
					tags: ["Leave - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Approve / Reject Leaves (HR, Admin or Manager)",
					description: "Process multiple leave requests in a single call. Returns per-leave results. Now also accepts a Manager token (restricted to their primary subordinates' leaves) — `/manager-bulk-update` below remains available for existing callers.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["leaveIDs", "status"],
									properties: {
										leaveIDs: { type: "array", items: { type: "string" }, description: "Array of leave IDs to process" },
										status: { type: "string", enum: ["Approved", "Rejected"] },
										remark: { type: "string", description: "Required when rejecting" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Per-leave results array" }, 400: { description: "Validation error" } }
				}
			},
			"/api/v1/leave/manager-bulk-update": {
				patch: {
					tags: ["Manager"],
					security: [{ bearerAuth: [] }],
					summary: "Manager Bulk Approve / Reject Team Leaves",
					description: "Manager processes multiple team leave requests. Only team members' leaves are accessible.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["leaveIDs", "status"],
									properties: {
										leaveIDs: { type: "array", items: { type: "string" } },
										status: { type: "string", enum: ["Approved", "Rejected"] },
										remark: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Per-leave results array" }, 403: { description: "Unauthorized — not team member's leave" } }
				}
			},
			"/api/v1/leave/carry-forward": {
				post: {
					tags: ["Leaves"],
					security: [{ bearerAuth: [] }],
					summary: "Year-End Leave Carry Forward (HR / Admin)",
					description: "Runs year-end carry-forward for leave balances — transfers eligible unused leave to the next year based on leave type configuration.",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										year: { type: "number", description: "The year to carry forward from", example: 2024 }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Carry-forward completed successfully" },
						500: { description: "Server error" }
					}
				}
			},

			/* ================= LEAVE ENCASHMENT ROUTES ================= */
			"/api/v1/leave/encashment": {
				post: {
					tags: ["Leave Encashment"],
					security: [{ bearerAuth: [] }],
					summary: "Create Leave Encashment (HR / Admin)",
					description: "HR or Admin triggers encashment of unused leave days for an employee. Per-day salary is pulled from the latest SalaryCalculation record (no hardcoded divisor). Validates org boundary, encashmentEnabled flag, balance availability, and maxEncashableDays cap.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeId", "leaveTypeId", "daysToEncash"],
									properties: {
										employeeId: { type: "string", description: "Employee ObjectId" },
										leaveTypeId: { type: "string", description: "LeaveType ObjectId (must have encashmentEnabled=true)" },
										daysToEncash: { type: "number", description: "Number of leave days to encash (must be > 0 and ≤ availableBalance)" },
										perDaySalary: { type: "number", description: "Optional override for per-day rate; if 0 or omitted, uses latest SalaryCalculation.perDaySalary" },
										reason: { type: "string", enum: ["Year-End", "Exit", "Manual"], default: "Manual" },
										notes: { type: "string" }
									}
								}
							}
						}
					},
					responses: {
						201: { description: "Encashment created", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, message: { type: "string" }, data: { $ref: "#/components/schemas/LeaveEncashment" } } } } } },
						400: { description: "Validation error — insufficient balance, maxEncashableDays exceeded, or encashment not enabled" },
						403: { description: "Leave type does not belong to employee's organization" },
						404: { description: "Employee or leave type not found" }
					}
				},
				get: {
					tags: ["Leave Encashment"],
					security: [{ bearerAuth: [] }],
					summary: "List Encashments (HR / Admin)",
					description: "Returns paginated encashment records for the requester's org and descendant orgs. Supports filtering by employee and leave type.",
					parameters: [
						{ in: "query", name: "employeeId", schema: { type: "string" }, description: "Filter by employee" },
						{ in: "query", name: "leaveTypeId", schema: { type: "string" }, description: "Filter by leave type" },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 20 } }
					],
					responses: {
						200: { description: "Paginated encashment list", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, data: { type: "array", items: { $ref: "#/components/schemas/LeaveEncashment" } }, pagination: { type: "object", properties: { total: { type: "integer" }, page: { type: "integer" }, limit: { type: "integer" }, pages: { type: "integer" } } } } } } } },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/leave/encashment/my": {
				get: {
					tags: ["Leave Encashment"],
					security: [{ bearerAuth: [] }],
					summary: "My Encashment History (Employee)",
					description: "Returns the authenticated employee's own encashment history, newest first.",
					responses: {
						200: { description: "Encashment history", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" }, data: { type: "array", items: { $ref: "#/components/schemas/LeaveEncashment" } } } } } } },
						400: { description: "Not authenticated as employee" }
					}
				}
			},
			"/api/v1/leave/encashment/eligible/{employeeId}": {
				get: {
					tags: ["Leave Encashment"],
					security: [{ bearerAuth: [] }],
					summary: "Encashment Eligibility (HR / Admin)",
					description: "Returns which leave types an employee can encash and the estimated payout. Only types with encashmentEnabled=true and remaining encashable days > 0 are returned. Per-day salary sourced from latest SalaryCalculation.",
					parameters: [
						{ in: "path", name: "employeeId", required: true, schema: { type: "string" }, description: "Employee ObjectId" }
					],
					responses: {
						200: {
							description: "Eligible leave types with encashable days and estimated amounts",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											perDaySalary: { type: "number" },
											data: {
												type: "array",
												items: {
													type: "object",
													properties: {
														leaveType: { type: "object", properties: { _id: { type: "string" }, name: { type: "string" }, color: { type: "string" } } },
														availableBalance: { type: "number" },
														encashedSoFar: { type: "number" },
														maxEncashableDays: { type: "number", description: "0 = unlimited" },
														encashableDays: { type: "number", description: "min(availableBalance, remaining cap)" },
														estimatedAmount: { type: "number" },
														perDaySalary: { type: "number" }
													}
												}
											}
										}
									}
								}
							}
						},
						404: { description: "Employee not found" }
					}
				}
			},

			"/api/v1/leave/check-half-day": {
				get: {
					tags: ["Leaves"],
					security: [{ bearerAuth: [] }],
					summary: "Check Half-Day Leave Eligibility (HR)",
					description: "Checks whether a half-day leave can be applied for a given employee on a specific date.",
					parameters: [
						{ in: "query", name: "employeeId", required: true, schema: { type: "string" }, description: "Employee ID" },
						{ in: "query", name: "date", required: true, schema: { type: "string", format: "date" }, description: "Date to check" }
					],
					responses: {
						200: { description: "Half-day eligibility result" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/leave/edit-approved-leave": {
				patch: {
					tags: ["Leaves"],
					security: [{ bearerAuth: [] }],
					summary: "Edit Approved Leave (HR, Admin or Manager)",
					description: "Allows HR, Admin or Manager to modify the details (dates, type, etc.) of an already-approved leave. A Manager caller is restricted to their primary subordinates. `/manager-edit-approved-leave` below remains available for existing callers.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										leaveID: { type: "string", description: "Leave ID to edit" },
										startDate: { type: "string", format: "date" },
										endDate: { type: "string", format: "date" },
										reason: { type: "string" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Approved leave updated" },
						404: { description: "Leave not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/leave/manager-edit-approved-leave": {
				patch: {
					tags: ["Leaves"],
					security: [{ bearerAuth: [] }],
					summary: "Manager Edit Approved Leave",
					description: "Allows a Manager to modify the details of an approved leave for a team member.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										leaveID: { type: "string" },
										startDate: { type: "string", format: "date" },
										endDate: { type: "string", format: "date" },
										reason: { type: "string" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Leave updated by manager" },
						403: { description: "Not authorized to edit this leave" },
						404: { description: "Leave not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/leave/change-leave-type": {
				patch: {
					tags: ["Leaves"],
					security: [{ bearerAuth: [] }],
					summary: "Change Leave Type (HR, Admin or Manager)",
					description: "Allows HR, Admin or Manager to change the leave type of an existing leave request (e.g. from Sick to Casual). A Manager caller is restricted to their primary subordinates. `/manager-change-leave-type` below remains available for existing callers.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["leaveID", "newLeaveType"],
									properties: {
										leaveID: { type: "string" },
										newLeaveType: { type: "string", description: "New leave type ID" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Leave type changed" },
						404: { description: "Leave not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/leave/manager-change-leave-type": {
				patch: {
					tags: ["Leaves"],
					security: [{ bearerAuth: [] }],
					summary: "Manager Change Leave Type",
					description: "Allows a Manager to change the leave type for a team member's leave.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["leaveID", "newLeaveType"],
									properties: {
										leaveID: { type: "string" },
										newLeaveType: { type: "string" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Leave type changed by manager" },
						403: { description: "Not authorized" },
						404: { description: "Leave not found" },
						500: { description: "Server error" }
					}
				}
			},

			/* ---- Employee (Missing Endpoints) ---- */

			/* ---- HR (Missing Endpoints) ---- */
			"/api/v1/HR/fix-employee-codes": {
				post: {
					tags: ["HR Profiles"],
					security: [{ bearerAuth: [] }],
					summary: "Fix Employee Codes (HR / Admin)",
					description: "Re-generates or fixes employee codes (empCode) for employees that have missing or incorrectly formatted codes.",
					responses: {
						200: { description: "Employee codes fixed successfully" },
						500: { description: "Server error" }
					}
				}
			},

			/* ---- Client Location (Missing Endpoints) ---- */
			"/api/v1/client-location/assign/{employeeID}": {
				put: {
					tags: ["Client Locations"],
					security: [{ bearerAuth: [] }],
					summary: "Assign Locations to Employee (HR / Admin / Manager)",
					description: "Assigns one or more client locations to a specific employee.",
					parameters: [{ in: "path", name: "employeeID", required: true, schema: { type: "string" }, description: "Employee ID" }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										locationIds: { type: "array", items: { type: "string" }, description: "Array of client location IDs" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Locations assigned to employee" },
						404: { description: "Employee not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/client-location/employee/{employeeID}": {
				get: {
					tags: ["Client Locations"],
					security: [{ bearerAuth: [] }],
					summary: "Get Employee's Assigned Locations (HR / Admin / Manager)",
					description: "Returns all client locations assigned to a specific employee.",
					parameters: [{ in: "path", name: "employeeID", required: true, schema: { type: "string" }, description: "Employee ID" }],
					responses: {
						200: { description: "Employee's assigned locations" },
						404: { description: "Employee not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/client-location/toggle-tracking/{employeeID}": {
				put: {
					tags: ["Client Locations"],
					security: [{ bearerAuth: [] }],
					summary: "Toggle Live Tracking for Employee (HR / Admin)",
					description: "Enables or disables live location tracking for a specific employee.",
					parameters: [{ in: "path", name: "employeeID", required: true, schema: { type: "string" }, description: "Employee ID" }],
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										enabled: { type: "boolean", description: "true to enable, false to disable tracking" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Tracking status toggled" },
						404: { description: "Employee not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/client-location/auto-detect": {
				get: {
					tags: ["Client Locations"],
					security: [{ bearerAuth: [] }],
					summary: "Auto-Detect Zone (Employee)",
					description: "Automatically detects which client location zone the authenticated employee is currently in based on their GPS coordinates.",
					parameters: [
						{ in: "query", name: "lat", required: true, schema: { type: "number" }, description: "Latitude", example: 28.4595 },
						{ in: "query", name: "lng", required: true, schema: { type: "number" }, description: "Longitude", example: 77.0266 }
					],
					responses: {
						200: { description: "Detected zone / client location" },
						404: { description: "No zone detected at current location" },
						500: { description: "Server error" }
					}
				}
			},

			"/api/v1/client-location/employee-config/{employeeID}": {
				patch: {
					tags: ["Client Locations"],
					security: [{ bearerAuth: [] }],
					summary: "Update Employee Geo Config (Admin / HR / Manager)",
					description: "Unified endpoint — updates zone assignment and/or live tracking toggle for an employee in a single call. Send only the fields you want to change.",
					parameters: [
						{ in: "path", name: "employeeID", required: true, schema: { type: "string" }, description: "Employee ID" }
					],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										locationIDs: {
											type: "array",
											items: { type: "string" },
											description: "Array of ClientLocation IDs to assign. Empty array = no restriction (all org zones allowed).",
											example: ["6650a1b2c3d4e5f6a7b8c9d0"]
										},
										liveTrackingEnabled: {
											type: "boolean",
											description: "Enable/disable live GPS tracking for this employee.",
											example: true
										}
									}
								}
							}
						}
					},
					responses: {
						200: {
							description: "Employee geo config updated",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean", example: true },
											message: { type: "string", example: "Employee geo config updated." },
											data: {
												type: "object",
												properties: {
													_id: { type: "string" },
													firstname: { type: "string" },
													lastname: { type: "string" },
													empCode: { type: "string" },
													liveTrackingEnabled: { type: "boolean" },
													allowedLocationIDs: {
														type: "array",
														items: {
															type: "object",
															properties: {
																_id: { type: "string" },
																name: { type: "string" },
																address: { type: "string" },
																radiusMeters: { type: "number" }
															}
														}
													}
												}
											}
										}
									}
								}
							}
						},
						400: { description: "Validation error (invalid locationIDs or liveTrackingEnabled type)" },
						404: { description: "Employee not found" },
						500: { description: "Server error" }
					}
				}
			},

			"/api/v1/client-location/employees-by-location/{locationID}": {
				get: {
					tags: ["Client Locations"],
					security: [{ bearerAuth: [] }],
					summary: "Get Employees Assigned to Zone (Admin / HR / Manager)",
					description: "Returns all active employees who have the specified ClientLocation in their allowedLocationIDs array. Used in the zone detail side panel.",
					parameters: [
						{ in: "path", name: "locationID", required: true, schema: { type: "string" }, description: "ClientLocation (Zone) ID" }
					],
					responses: {
						200: {
							description: "List of employees assigned to this zone",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean", example: true },
											data: {
												type: "array",
												items: {
													type: "object",
													properties: {
														_id: { type: "string" },
														firstname: { type: "string", example: "Ramesh" },
														lastname: { type: "string", example: "Kumar" },
														empCode: { type: "string", example: "EMP-042" },
														liveTrackingEnabled: { type: "boolean", example: true },
														department: { type: "object", properties: { _id: { type: "string" }, name: { type: "string" } } },
														designation: { type: "object", properties: { _id: { type: "string" }, name: { type: "string" } } }
													}
												}
											}
										}
									}
								}
							}
						},
						500: { description: "Server error" }
					}
				}
			},

			"/api/v1/client-location/employees-geo": {
				get: {
					tags: ["Client Locations"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Employees with Geo Config (Admin / HR / Manager)",
					description: "Returns all active employees in the org with their liveTrackingEnabled status, allowedLocationIDs (populated), department, designation, and attendance mode. Used in the Employees tab of Geo Management.",
					responses: {
						200: {
							description: "List of employees with geo config",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean", example: true },
											data: {
												type: "array",
												items: {
													type: "object",
													properties: {
														_id: { type: "string" },
														firstname: { type: "string", example: "Ramesh" },
														lastname: { type: "string", example: "Kumar" },
														empCode: { type: "string", example: "EMP-042" },
														liveTrackingEnabled: { type: "boolean", example: true },
														attendanceModeOverride: { type: "string", example: "Field", enum: ["Office", "Field", "WFH", null] },
														department: { type: "object", properties: { _id: { type: "string" }, name: { type: "string" } } },
														designation: { type: "object", properties: { _id: { type: "string" }, name: { type: "string" } } },
														allowedLocationIDs: {
															type: "array",
															items: { type: "object", properties: { _id: { type: "string" }, name: { type: "string" }, address: { type: "string" }, radiusMeters: { type: "number" } } }
														}
													}
												}
											}
										}
									}
								}
							}
						},
						500: { description: "Server error" }
					}
				}
			},

			"/api/v1/client-location/bulk-employee-config": {
				patch: {
					tags: ["Client Locations"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Update Employee Geo Config (Admin / HR / Manager)",
					description: "Updates zone assignment and/or live tracking toggle for multiple employees at once. Send only the fields you want to change (locationIDs and/or liveTrackingEnabled).",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeIDs"],
									properties: {
										employeeIDs: {
											type: "array",
											items: { type: "string" },
											description: "Array of Employee IDs to update",
											example: ["6650a1b2c3d4e5f6a7b8c9d0", "6650a1b2c3d4e5f6a7b8c9d1"]
										},
										locationIDs: {
											type: "array",
											items: { type: "string" },
											description: "Array of ClientLocation IDs to assign. Empty array = remove all restrictions.",
											example: ["6650a1b2c3d4e5f6a7b8c9d2"]
										},
										liveTrackingEnabled: {
											type: "boolean",
											description: "Enable/disable live GPS tracking for all selected employees.",
											example: true
										}
									}
								}
							}
						}
					},
					responses: {
						200: {
							description: "Bulk update successful",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean", example: true },
											message: { type: "string", example: "Updated 5 employee(s)." },
											modifiedCount: { type: "number", example: 5 }
										}
									}
								}
							}
						},
						400: { description: "Validation error" },
						500: { description: "Server error" }
					}
				}
			},

			/* ---- Appraisal Cycle (Missing Endpoints) ---- */
			"/api/v1/appraisal-cycle/active": {
				get: {
					tags: ["Appraisal - Cycles"],
					security: [{ bearerAuth: [] }],
					summary: "Get Active Appraisal Cycles (Any Authenticated User)",
					description: "Returns all currently active appraisal cycles visible to the authenticated user (employee, manager, or HR).",
					responses: {
						200: { description: "Active appraisal cycles" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/appraisal-cycle/normalize/{id}": {
				post: {
					tags: ["Appraisal - Cycles"],
					security: [{ bearerAuth: [] }],
					summary: "Run Score Normalization for Cycle (HR / Admin)",
					description: "Runs normalization algorithm on all appraisal scores within the specified cycle to eliminate rater bias.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Appraisal Cycle ID" }],
					responses: {
						200: { description: "Normalization completed" },
						404: { description: "Cycle not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/appraisal-cycle/calibration/{id}": {
				get: {
					tags: ["Appraisal - Cycles"],
					security: [{ bearerAuth: [] }],
					summary: "Get Calibration Data for Cycle (HR / Admin)",
					description: "Returns calibration data (rating distributions, outliers, etc.) for the specified appraisal cycle.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Appraisal Cycle ID" }],
					responses: {
						200: { description: "Calibration data" },
						404: { description: "Cycle not found" },
						500: { description: "Server error" }
					}
				},
				post: {
					tags: ["Appraisal - Cycles"],
					security: [{ bearerAuth: [] }],
					summary: "Save Calibration Data for Cycle (HR / Admin)",
					description: "Saves manual calibration adjustments to scores within the specified appraisal cycle.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Appraisal Cycle ID" }],
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										adjustments: { type: "array", items: { type: "object" }, description: "Array of score adjustments" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Calibration saved" },
						404: { description: "Cycle not found" },
						500: { description: "Server error" }
					}
				}
			},

			/* ---- Appraisal (Missing Endpoints) ---- */
			"/api/v1/appraisal/all": {
				get: {
					tags: ["Appraisal - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Appraisals (HR / Admin)",
					description: "Returns paginated appraisal records across the organization.",
					parameters: [
						{ in: "query", name: "cycleId", schema: { type: "string" } },
						{ in: "query", name: "status", schema: { type: "string", enum: ["Draft", "Self-Pending", "Manager-Pending", "HR-Pending", "Approved", "Rejected"] } },
						{ in: "query", name: "departmentId", schema: { type: "string" } },
						{ in: "query", name: "designationId", schema: { type: "string" } },
						{ in: "query", name: "managerId", schema: { type: "string" } },
						{ in: "query", name: "grade", schema: { type: "string" } },
						{ in: "query", name: "search", schema: { type: "string" }, description: "Case-insensitive match against employee first/last name or emp code" },
						{ in: "query", name: "organizationID", schema: { type: "string" }, description: "Narrow to one organization (+ its descendants)" },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 50 } }
					],
					responses: {
						200: { description: "OK — { success, data, pagination: { total, page, limit, pages } }" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/appraisal/one/{id}": {
				get: {
					tags: ["Appraisal - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Get Appraisal by ID",
					description: "Returns a single appraisal record by its ID. Accessible by the employee, their manager, and HR/Admin.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Appraisal ID" }],
					responses: {
						200: { description: "Appraisal record" },
						404: { description: "Appraisal not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/appraisal/reject": {
				post: {
					tags: ["Appraisal - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Reject Appraisal (HR / Admin)",
					description: "HR or Admin rejects an appraisal with a rejection reason.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["appraisalId", "reason"],
									properties: {
										appraisalId: { type: "string" },
										reason: { type: "string", example: "Manager review incomplete" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Appraisal rejected" },
						404: { description: "Appraisal not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/appraisal/bulk-approve": {
				post: {
					tags: ["Appraisal - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Approve Appraisals (HR / Admin)",
					description: "Approves multiple appraisal records in a single request.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["appraisalIds"],
									properties: {
										appraisalIds: { type: "array", items: { type: "string" }, description: "Array of Appraisal IDs to approve" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Appraisals bulk approved" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/appraisal/delete-manager-review/{id}": {
				delete: {
					tags: ["Appraisal - Reviews"],
					security: [{ bearerAuth: [] }],
					summary: "Delete Manager Review (Manager)",
					description: "Allows a manager to delete their submitted review for a team member's appraisal.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Appraisal ID" }],
					responses: {
						200: { description: "Manager review deleted" },
						403: { description: "Not authorized" },
						404: { description: "Appraisal not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/appraisal/reports/department-wise": {
				get: {
					tags: ["Appraisal - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Department-Wise Appraisal Report (HR / Admin)",
					parameters: [
						{ in: "query", name: "cycleId", required: true, schema: { type: "string" } },
						{ in: "query", name: "search", schema: { type: "string" }, description: "Match against department name" },
						{ in: "query", name: "organizationID", schema: { type: "string" } }
					],
					responses: { 200: { description: "Department-wise appraisal summary" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/appraisal/reports/rating-distribution": {
				get: {
					tags: ["Appraisal - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Rating Distribution Report (HR / Admin)",
					parameters: [
						{ in: "query", name: "cycleId", required: true, schema: { type: "string" } },
						{ in: "query", name: "organizationID", schema: { type: "string" } }
					],
					responses: { 200: { description: "Rating distribution data" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/appraisal/reports/increment-impact": {
				get: {
					tags: ["Appraisal - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Increment Impact Report (HR / Admin)",
					parameters: [
						{ in: "query", name: "cycleId", required: true, schema: { type: "string" } },
						{ in: "query", name: "organizationID", schema: { type: "string" } }
					],
					responses: { 200: { description: "Increment impact analysis" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/appraisal/reports/manager-wise": {
				get: {
					tags: ["Appraisal - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Manager-Wise Appraisal Report (HR / Admin)",
					parameters: [
						{ in: "query", name: "cycleId", required: true, schema: { type: "string" } },
						{ in: "query", name: "search", schema: { type: "string" }, description: "Match against manager name" },
						{ in: "query", name: "organizationID", schema: { type: "string" } }
					],
					responses: { 200: { description: "Manager-wise appraisal data" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/appraisal/reports/top-performers": {
				get: {
					tags: ["Appraisal - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Top Performers Report (HR / Admin)",
					parameters: [
						{ in: "query", name: "cycleId", required: true, schema: { type: "string" } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 10 }, description: "Top-N cutoff, not a page size" },
						{ in: "query", name: "departmentId", schema: { type: "string" } },
						{ in: "query", name: "search", schema: { type: "string" }, description: "Match against employee first/last name or emp code" },
						{ in: "query", name: "organizationID", schema: { type: "string" } }
					],
					responses: { 200: { description: "Top performers list" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/appraisal/reports/pending-overdue": {
				get: {
					tags: ["Appraisal - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Pending & Overdue Appraisals Report (HR / Admin)",
					parameters: [
						{ in: "query", name: "cycleId", required: true, schema: { type: "string" } },
						{ in: "query", name: "organizationID", schema: { type: "string" } }
					],
					responses: { 200: { description: "Pending and overdue appraisal data" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/appraisal/reports/salary-revision": {
				get: {
					tags: ["Appraisal - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Salary Revision Report (HR / Admin)",
					description: "Paginated — `summary` totals are computed over the whole matched set, `revisions` is just the current page.",
					parameters: [
						{ in: "query", name: "cycleId", required: true, schema: { type: "string" } },
						{ in: "query", name: "departmentId", schema: { type: "string" } },
						{ in: "query", name: "search", schema: { type: "string" }, description: "Match against employee first/last name or emp code" },
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 50 } }
					],
					responses: { 200: { description: "OK — { success, data: { summary, revisions, pagination } }" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/appraisal/reports/cycle-comparison": {
				get: {
					tags: ["Appraisal - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Cycle Comparison Report (HR / Admin)",
					parameters: [
						{ in: "query", name: "currentCycleId", required: true, schema: { type: "string" } },
						{ in: "query", name: "previousCycleId", required: true, schema: { type: "string" } },
						{ in: "query", name: "organizationID", schema: { type: "string" } }
					],
					responses: { 200: { description: "Cycle comparison data" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/appraisal/reports/kpi-analysis": {
				get: {
					tags: ["Appraisal - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "KPI Analysis Report (HR / Admin)",
					parameters: [
						{ in: "query", name: "cycleId", required: true, schema: { type: "string" } },
						{ in: "query", name: "search", schema: { type: "string" }, description: "Match against KPI criteria name" },
						{ in: "query", name: "organizationID", schema: { type: "string" } }
					],
					responses: { 200: { description: "KPI analysis data" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/appraisal/reports/score-variance": {
				get: {
					tags: ["Appraisal - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Score Variance Report (HR / Admin)",
					description: "Paginated (skip/limit via a `pagination` object in the response).",
					parameters: [
						{ in: "query", name: "cycleId", required: true, schema: { type: "string" } },
						{ in: "query", name: "threshold", schema: { type: "number", default: 15 }, description: "Minimum |self − manager| score gap to include" },
						{ in: "query", name: "search", schema: { type: "string" }, description: "Match against employee name/empCode/department" },
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "page", schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", schema: { type: "integer", default: 50 } }
					],
					responses: { 200: { description: "OK — { success, data, pagination }" }, 500: { description: "Server error" } }
				}
			},
			"/api/v1/appraisal/pay-bonus": {
				post: {
					tags: ["Appraisal - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Pay Bonus (HR / Admin)",
					description: "Records a bonus payment for one or more employees linked to their appraisal.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										appraisalId: { type: "string" },
										bonusAmount: { type: "number" },
										paymentDate: { type: "string", format: "date" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Bonus paid" },
						404: { description: "Appraisal not found" },
						500: { description: "Server error" }
					}
				}
			},
			"/api/v1/appraisal/revision-history/{employeeId}": {
				get: {
					tags: ["Appraisal - Reports"],
					security: [{ bearerAuth: [] }],
					summary: "Get Salary Revision History (Any Authenticated User)",
					description: "Returns the full salary revision history for an employee across all appraisal cycles.",
					parameters: [{ in: "path", name: "employeeId", required: true, schema: { type: "string" }, description: "Employee ID" }],
					responses: {
						200: { description: "Salary revision history" },
						500: { description: "Server error" }
					}
				}
			},

			/* ---- Admin (Missing Endpoints) ---- */
			/* NOTE: sidebar-config/{role} GET+PUT documented once already above (Admin - Sidebar tag) —
			   this used to be a duplicate key that silently shadowed the GET method at runtime. */

			// ─────────────────────────────────────────────────────────────────────────────────────────
			// COMP-OFF — New endpoints (scan-attendance, convert-overtime)
			// ─────────────────────────────────────────────────────────────────────────────────────────

			"/api/v1/comp-off-request/scan-attendance": {
				post: {
					tags: ["Comp-Off"],
					security: [{ bearerAuth: [] }],
					summary: "Scan Attendance for Comp-Off (HR/Admin)",
					description: "Scans attendance records in a date range and auto-creates CompOff requests for employees who worked on holidays or weekly-offs. Behavior depends on `compOffAutoCreationMode` in Working Hours config (Auto = auto-approve, Manual = creates Pending requests).",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["startDate", "endDate"],
									properties: {
										startDate: { type: "string", format: "date", example: "2025-01-01", description: "Range start date (YYYY-MM-DD)" },
										endDate:   { type: "string", format: "date", example: "2025-01-31", description: "Range end date (YYYY-MM-DD)" },
										organizationID: { type: "string", description: "Optional org filter — defaults to requester's org" }
									}
								}
							}
						}
					},
					responses: {
						200: {
							description: "Scan results",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											message: { type: "string" },
											data: {
												type: "object",
												properties: {
													created: { type: "integer", description: "Number of new requests created" },
													skipped: { type: "integer", description: "Skipped (request already exists)" },
													errors:  { type: "integer" }
												}
											}
										}
									}
								}
							}
						},
						400: { description: "Invalid date range" },
						403: { description: "Forbidden — HR/Admin only" },
						500: { description: "Server error" }
					}
				}
			},

			"/api/v1/comp-off-request/convert-overtime": {
				post: {
					tags: ["Comp-Off"],
					security: [{ bearerAuth: [] }],
					summary: "Convert Overtime to Comp-Off (HR/Admin)",
					description: "Scans regular-workday attendance records for hours exceeding `standardWorkingHours + overtimeCompOffThresholdHours` and creates `dayType='Overtime'` CompOff requests. Requires `overtimeCompOffEnabled=true` in Working Hours config.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["startDate", "endDate"],
									properties: {
										startDate: { type: "string", format: "date", example: "2025-01-01" },
										endDate:   { type: "string", format: "date", example: "2025-01-31" },
										organizationID: { type: "string", description: "Optional org filter" }
									}
								}
							}
						}
					},
					responses: {
						200: {
							description: "Conversion results",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											message: { type: "string" },
											data: {
												type: "object",
												properties: {
													created: { type: "integer" },
													skipped: { type: "integer" },
													errors:  { type: "integer" }
												}
											}
										}
									}
								}
							}
						},
						400: { description: "Overtime conversion not enabled or invalid date range" },
						403: { description: "Forbidden — HR/Admin only" },
						500: { description: "Server error" }
					}
				}
			},

			// ─────────────────────────────────────────────────────────────────────────────────────────
			// HOLIDAY — Missing PUT and DELETE
			// ─────────────────────────────────────────────────────────────────────────────────────────

			"/api/v1/holiday/{holidayID}": {
				get: {
					tags: ["Holiday"],
					security: [{ bearerAuth: [] }],
					summary: "Get Single Holiday",
					parameters: [{ in: "path", name: "holidayID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Holiday details" }, 404: { description: "Not found" } }
				},
				put: {
					tags: ["Holiday"],
					security: [{ bearerAuth: [] }],
					summary: "Update Holiday (HR/Admin)",
					parameters: [{ in: "path", name: "holidayID", required: true, schema: { type: "string" } }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										name:        { type: "string", example: "Republic Day" },
										date:        { type: "string", format: "date", example: "2025-01-26" },
										description: { type: "string" },
										isOptional:  { type: "boolean", description: "Optional holiday (employee choice)" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Holiday updated" }, 404: { description: "Not found" } }
				},
				delete: {
					tags: ["Holiday"],
					security: [{ bearerAuth: [] }],
					summary: "Delete Holiday (HR/Admin)",
					parameters: [{ in: "path", name: "holidayID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Holiday deleted" }, 404: { description: "Not found" } }
				}
			},

			// ─────────────────────────────────────────────────────────────────────────────────────────
			// POLICY
			// ─────────────────────────────────────────────────────────────────────────────────────────

			"/api/v1/policy/create": {
				post: {
					tags: ["Policy"],
					security: [{ bearerAuth: [] }],
					summary: "Create Policy (HR/Admin) — saves as Draft",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["title", "category", "content"],
									properties: {
										title:             { type: "string", example: "Leave Policy 2025" },
										category:          { type: "string", enum: ["HR", "IT", "Finance", "Operations", "Legal", "General"], example: "HR" },
										content:           { type: "string", description: "Full policy text / HTML" },
										applicableTo:      { type: "string", enum: ["All", "Department", "Designation", "Employment Type"], default: "All" },
										applicableIDs:     { type: "array", items: { type: "string" }, description: "Department / Designation IDs when applicableTo is scoped" },
										employmentTypes:   { type: "array", items: { type: "string" }, example: ["Full-Time", "Part-Time"] },
										effectiveDate:     { type: "string", format: "date", example: "2025-04-01" },
										expiryDate:        { type: "string", format: "date" },
										isLegallyMandated: { type: "boolean", default: false },
										requiresAcknowledgment: { type: "boolean", default: true },
										acknowledgmentDeadlineDays: { type: "integer", example: 7 },
										version:           { type: "string", example: "1.0" }
									}
								}
							}
						}
					},
					responses: {
						201: { description: "Policy created (status: Draft)" },
						400: { description: "Validation error" },
						500: { description: "Server error" }
					}
				}
			},

			"/api/v1/policy/all": {
				get: {
					tags: ["Policy"],
					security: [{ bearerAuth: [] }],
					summary: "List All Policies (HR/Admin/Employee)",
					description: "Returns all policies. Supports query filters: `?status=Published`, `?category=HR`, `?isLegallyMandated=true`, `?reviewDue=true`.",
					parameters: [
						{ in: "query", name: "status",           schema: { type: "string", enum: ["Draft", "Under Review", "Published", "Archived"] } },
						{ in: "query", name: "category",         schema: { type: "string" } },
						{ in: "query", name: "isLegallyMandated",schema: { type: "boolean" } },
						{ in: "query", name: "reviewDue",        schema: { type: "boolean" }, description: "Filter policies due for review" }
					],
					responses: { 200: { description: "Policy list" }, 500: { description: "Server error" } }
				}
			},

			"/api/v1/policy/bulk-assign": {
				post: {
					tags: ["Policy"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk Assign Policies to Employees (HR/Admin)",
					description: "Assigns all currently active/published policies applicable to a set of employees. Useful on new employee onboarding. Pass either `employeeIds[]` or a scope.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										employeeIds:     { type: "array", items: { type: "string" }, description: "Explicit list of employee IDs" },
										scope:           { type: "string", enum: ["department", "designation", "employment_type"], description: "Scope-based assignment" },
										scopeId:         { type: "string", description: "Department or Designation ID (when scope is set)" },
										employmentTypes: { type: "array", items: { type: "string" }, description: "Employment types (when scope = employment_type)" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Assignment summary" },
						400: { description: "Validation error" },
						500: { description: "Server error" }
					}
				}
			},

			"/api/v1/policy/compliance/summary": {
				get: {
					tags: ["Policy"],
					security: [{ bearerAuth: [] }],
					summary: "Acknowledgment Compliance Summary (HR/Admin)",
					description: "Returns org-wide compliance rates per policy — how many employees have acknowledged each policy.",
					responses: { 200: { description: "Compliance summary" }, 500: { description: "Server error" } }
				}
			},

			"/api/v1/policy/my/list": {
				get: {
					tags: ["Policy"],
					security: [{ bearerAuth: [] }],
					summary: "My Applicable Policies (Employee/Manager)",
					description: "Returns all published policies applicable to the current employee, with their read and acknowledgment status.",
					responses: { 200: { description: "My policies with acknowledgment status" }, 500: { description: "Server error" } }
				}
			},

			"/api/v1/policy/my/acknowledgments": {
				get: {
					tags: ["Policy"],
					security: [{ bearerAuth: [] }],
					summary: "My Acknowledgment History (Employee/Manager)",
					description: "Returns the full acknowledgment history of the current employee across all policies.",
					responses: { 200: { description: "Acknowledgment history" }, 500: { description: "Server error" } }
				}
			},

			"/api/v1/policy/{policyID}": {
				get: {
					tags: ["Policy"],
					security: [{ bearerAuth: [] }],
					summary: "Get Single Policy",
					description: "Returns full policy details. For employees, includes their personal read/acknowledged status.",
					parameters: [{ in: "path", name: "policyID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Policy details" }, 404: { description: "Not found" } }
				},
				put: {
					tags: ["Policy"],
					security: [{ bearerAuth: [] }],
					summary: "Update Policy (HR/Admin)",
					description: "Updates policy content and/or metadata. Only allowed when policy is in Draft or Archived state.",
					parameters: [{ in: "path", name: "policyID", required: true, schema: { type: "string" } }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										title:             { type: "string" },
										category:          { type: "string" },
										content:           { type: "string" },
										effectiveDate:     { type: "string", format: "date" },
										expiryDate:        { type: "string", format: "date" },
										isLegallyMandated: { type: "boolean" },
										requiresAcknowledgment: { type: "boolean" },
										acknowledgmentDeadlineDays: { type: "integer" },
										version:           { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Policy updated" }, 400: { description: "Validation error" }, 404: { description: "Not found" } }
				},
				delete: {
					tags: ["Policy"],
					security: [{ bearerAuth: [] }],
					summary: "Archive Policy (HR/Admin) — soft delete",
					description: "Soft-archives a policy. Archived policies are hidden from employees but can be restored.",
					parameters: [{ in: "path", name: "policyID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Policy archived" }, 404: { description: "Not found" } }
				}
			},

			"/api/v1/policy/{policyID}/unarchive": {
				patch: {
					tags: ["Policy"],
					security: [{ bearerAuth: [] }],
					summary: "Restore Archived Policy to Draft (HR/Admin)",
					parameters: [{ in: "path", name: "policyID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Policy restored to Draft" }, 404: { description: "Not found" } }
				}
			},

			"/api/v1/policy/{policyID}/submit-review": {
				post: {
					tags: ["Policy"],
					security: [{ bearerAuth: [] }],
					summary: "Submit Policy for Review (HR-HR / HR-Manager)",
					description: "Moves a Draft policy to 'Under Review' for HR-Admin or Admin approval.",
					parameters: [{ in: "path", name: "policyID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Policy submitted for review" }, 400: { description: "Not in Draft state" } }
				}
			},

			"/api/v1/policy/{policyID}/approve": {
				post: {
					tags: ["Policy"],
					security: [{ bearerAuth: [] }],
					summary: "Approve & Publish Policy (HR-Admin / Admin)",
					description: "Approves an 'Under Review' policy and automatically publishes it, making it visible to employees.",
					parameters: [{ in: "path", name: "policyID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Policy approved and published" }, 400: { description: "Not under review" } }
				}
			},

			"/api/v1/policy/{policyID}/reject-review": {
				post: {
					tags: ["Policy"],
					security: [{ bearerAuth: [] }],
					summary: "Reject Policy Review (HR-Admin / Admin)",
					description: "Rejects an 'Under Review' policy, returning it to Draft with a rejection note.",
					parameters: [{ in: "path", name: "policyID", required: true, schema: { type: "string" } }],
					requestBody: {
						required: false,
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										note: { type: "string", description: "Reason for rejection", example: "Please update the leave carry-forward clause." }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Policy rejected, moved back to Draft" }, 400: { description: "Not under review" } }
				}
			},

			"/api/v1/policy/{policyID}/publish": {
				post: {
					tags: ["Policy"],
					security: [{ bearerAuth: [] }],
					summary: "Directly Publish Policy (HR-Admin / Admin, bypass review)",
					description: "Directly publishes a Draft or Under Review policy without going through the approval workflow.",
					parameters: [{ in: "path", name: "policyID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Policy published" } }
				}
			},

			"/api/v1/policy/{policyID}/mark-read": {
				post: {
					tags: ["Policy"],
					security: [{ bearerAuth: [] }],
					summary: "Mark Policy as Read (Employee/Manager)",
					description: "Marks the policy as read for the current employee. Required before acknowledgment is possible.",
					parameters: [{ in: "path", name: "policyID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Marked as read" }, 404: { description: "Policy not found" } }
				}
			},

			"/api/v1/policy/{policyID}/acknowledge": {
				post: {
					tags: ["Policy"],
					security: [{ bearerAuth: [] }],
					summary: "Acknowledge Policy (Employee/Manager)",
					description: "Employee formally acknowledges they have read and understood the policy. Requires `hasBeenRead = true`.",
					parameters: [{ in: "path", name: "policyID", required: true, schema: { type: "string" } }],
					responses: {
						200: { description: "Policy acknowledged" },
						400: { description: "Must mark as read first" },
						409: { description: "Already acknowledged" }
					}
				}
			},

			"/api/v1/policy/{policyID}/acknowledgments": {
				get: {
					tags: ["Policy"],
					security: [{ bearerAuth: [] }],
					summary: "Policy Acknowledgment Report (HR/Admin)",
					description: "Returns who has and has not acknowledged the policy — useful for compliance follow-up.",
					parameters: [{ in: "path", name: "policyID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Acknowledgment breakdown by employee" } }
				}
			},

			"/api/v1/policy/{policyID}/trigger-reacknowledgment": {
				post: {
					tags: ["Policy"],
					security: [{ bearerAuth: [] }],
					summary: "Trigger Re-Acknowledgment Cycle (HR/Admin)",
					description: "Resets all employee acknowledgment statuses for this policy and starts a new acknowledgment cycle (e.g., annual review).",
					parameters: [{ in: "path", name: "policyID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Re-acknowledgment cycle started" } }
				}
			},

			// ─────────────────────────────────────────────────────────────────────────────────────────
			// PROBATION
			// ─────────────────────────────────────────────────────────────────────────────────────────

			"/api/v1/probation/my": {
				get: {
					tags: ["Probation"],
					security: [{ bearerAuth: [] }],
					summary: "Get My Probation Status (Employee)",
					description: "Returns the current employee's probation record including status, end date, and any extensions.",
					responses: { 200: { description: "Probation record" }, 404: { description: "No active probation" } }
				}
			},

			"/api/v1/probation/all": {
				get: {
					tags: ["Probation"],
					security: [{ bearerAuth: [] }],
					summary: "Get All Probations (HR/Admin)",
					description: "Returns all probation records for the organization. Supports query filters: `?status=Active|Confirmed|Terminated|Extended`.",
					parameters: [
						{ in: "query", name: "status", schema: { type: "string", enum: ["Active", "Confirmed", "Terminated", "Extended"] } },
						{ in: "query", name: "organizationID", schema: { type: "string" } }
					],
					responses: { 200: { description: "Probation list" }, 500: { description: "Server error" } }
				}
			},

			"/api/v1/probation/due-soon": {
				get: {
					tags: ["Probation"],
					security: [{ bearerAuth: [] }],
					summary: "Get Probations Due Soon (HR/Admin)",
					description: "Returns probation records that are ending within the next 30 days, to prompt HR action.",
					responses: { 200: { description: "Probations ending soon" } }
				}
			},

			"/api/v1/probation/initiate": {
				post: {
					tags: ["Probation"],
					security: [{ bearerAuth: [] }],
					summary: "Initiate Probation for Employee (HR/Admin)",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeId", "probationEndDate"],
									properties: {
										employeeId:      { type: "string", description: "Employee ID" },
										probationEndDate:{ type: "string", format: "date", example: "2025-07-01", description: "Initial probation end date" },
										note:            { type: "string", description: "HR note (optional)" }
									}
								}
							}
						}
					},
					responses: {
						201: { description: "Probation initiated" },
						400: { description: "Employee already on probation" },
						404: { description: "Employee not found" }
					}
				}
			},

			"/api/v1/probation/{id}": {
				get: {
					tags: ["Probation"],
					security: [{ bearerAuth: [] }],
					summary: "Get Single Probation Record (HR/Admin)",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Probation details" }, 404: { description: "Not found" } }
				}
			},

			"/api/v1/probation/confirm/{id}": {
				patch: {
					tags: ["Probation"],
					security: [{ bearerAuth: [] }],
					summary: "Confirm Employee (Probation Passed) (HR/Admin)",
					description: "Marks probation as Confirmed — employee becomes permanent. Updates employee status to 'Confirmed'.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Probation record ID" }],
					requestBody: {
						required: false,
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										note:           { type: "string", description: "HR confirmation note" },
										confirmationDate: { type: "string", format: "date" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Employee confirmed" }, 400: { description: "Not in Active/Extended probation" } }
				}
			},

			"/api/v1/probation/extend/{id}": {
				patch: {
					tags: ["Probation"],
					security: [{ bearerAuth: [] }],
					summary: "Extend Probation Period (HR/Admin)",
					description: "Extends the probation end date by a given number of days or to a specific date.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										extensionDays:       { type: "integer", example: 30, description: "Extend by N days" },
										newProbationEndDate: { type: "string", format: "date", description: "Or provide explicit new end date" },
										reason:              { type: "string", description: "Reason for extension" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Probation extended" }, 400: { description: "Validation error" } }
				}
			},

			"/api/v1/probation/terminate/{id}": {
				patch: {
					tags: ["Probation"],
					security: [{ bearerAuth: [] }],
					summary: "Terminate During Probation (HR/Admin)",
					description: "Terminates the employee during probation period. Updates employee status to 'Terminated'.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["reason"],
									properties: {
										reason:           { type: "string", description: "Termination reason", example: "Performance not meeting expectations" },
										terminationDate:  { type: "string", format: "date" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Employee terminated during probation" }, 400: { description: "Not in active probation" } }
				}
			},

			// ─────────────────────────────────────────────────────────────────────────────────────────
			// STATUTORY CONFIG
			// ─────────────────────────────────────────────────────────────────────────────────────────

			"/api/v1/statutory-config/": {
				get: {
					tags: ["Statutory Config"],
					security: [{ bearerAuth: [] }],
					summary: "Get Statutory Config (Admin or STATUTORY_CONFIG permission)",
					description: "Returns the per-organisation PF, ESI, PT, LWF and TDS configuration (auto-creates with defaults if none exists). PER-ORG layer — a group can run a different statutory setup per child company (TDS on/off, Old/New regime, PF/ESI/PT/LWF); at salary calc it resolves current-org → parent → default. Requires the STATUTORY_CONFIG permission (Admin bypasses). Optional query param 'organizationID' targets a specific org (defaults to the caller's own org; Owner/scoped-HR may pass a CHILD org within their hierarchy, Admin any org). guardOrgScope returns 403 for an out-of-hierarchy org.",
						parameters: [
							{ in: "query", name: "organizationID", required: false, schema: { type: "string" }, description: "Target org (defaults to caller's own org; Owner/scoped-HR may pass a child org within their hierarchy, Admin any org)." }
						],
					responses: {
						200: {
							description: "Statutory config",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											data: {
												type: "object",
												properties: {
													pf: {
														type: "object",
														properties: {
															enabled:             { type: "boolean" },
															employeeRate:        { type: "number", description: "Employee contribution % (default 12)" },
															employerRate:        { type: "number", description: "Employer contribution % (default 12)" },
															wageLimit:          { type: "number", description: "PF wage ceiling (default 15000)" },
															applyOnBasicOnly:   { type: "boolean" }
														}
													},
													esi: {
														type: "object",
														properties: {
															enabled:             { type: "boolean" },
															employeeRate:        { type: "number", description: "Employee ESI % (default 0.75)" },
															employerRate:        { type: "number", description: "Employer ESI % (default 3.25)" },
															wageLimit:          { type: "number", description: "ESI wage ceiling (default 21000)" }
														}
													},
													pt: {
														type: "object",
														properties: {
															enabled:  { type: "boolean" },
															state:    { type: "string", example: "Maharashtra" },
															slabs:    { type: "array", items: { type: "object" }, description: "Monthly gross → PT amount slabs" }
														}
													},
													tds: {
														type: "object",
														properties: {
															enabled:     { type: "boolean" },
															regime:      { type: "string", enum: ["Old", "New"], default: "New" },
															surchargeEnabled: { type: "boolean" }
														}
													}
												}
											}
										}
									}
								}
							}
						},
						500: { description: "Server error" }
					}
				},
				put: {
					tags: ["Statutory Config"],
					security: [{ bearerAuth: [] }],
					summary: "Update Statutory Config (Admin or STATUTORY_CONFIG permission)",
					description: "Creates or updates the per-organisation PF, ESI, PT, LWF and TDS configuration (send only the sections you want to update). Requires the STATUTORY_CONFIG permission (Admin bypasses). Optional query param 'organizationID' targets a specific org (defaults to the caller's own org; Owner/scoped-HR may edit a CHILD org within their hierarchy, Admin any org). guardOrgScope returns 403 for an out-of-hierarchy org.",
					parameters: [
						{ in: "query", name: "organizationID", required: false, schema: { type: "string" }, description: "Target org (defaults to caller's own org; Owner/scoped-HR may edit a child org within their hierarchy, Admin any org)." }
					],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										pf: {
											type: "object",
											properties: {
												enabled:            { type: "boolean" },
												employeeRate:       { type: "number", example: 12 },
												employerRate:       { type: "number", example: 12 },
												wageLimit:         { type: "number", example: 15000 },
												applyOnBasicOnly:  { type: "boolean", example: true }
											}
										},
										esi: {
											type: "object",
											properties: {
												enabled:            { type: "boolean" },
												employeeRate:       { type: "number", example: 0.75 },
												employerRate:       { type: "number", example: 3.25 },
												wageLimit:         { type: "number", example: 21000 }
											}
										},
										pt: {
											type: "object",
											properties: {
												enabled:  { type: "boolean" },
												state:    { type: "string", example: "Maharashtra" },
												slabs:    {
													type: "array",
													items: {
														type: "object",
														properties: {
															upTo:   { type: "number", description: "Gross salary up to (null = no limit)" },
															amount: { type: "number", description: "PT deduction amount" }
														}
													}
												}
											}
										},
										tds: {
											type: "object",
											properties: {
												enabled:          { type: "boolean" },
												regime:           { type: "string", enum: ["Old", "New"] },
												surchargeEnabled: { type: "boolean" }
											}
										}
									}
								}
							}
						}
					},
					responses: { 200: { description: "Config saved" }, 400: { description: "Validation error" }, 500: { description: "Server error" } }
				}
			},

			"/api/v1/statutory-config/pt-slabs/{state}": {
				get: {
					tags: ["Statutory Config"],
					security: [{ bearerAuth: [] }],
					summary: "Get Built-in PT Slabs for a State (Admin or STATUTORY_CONFIG permission)",
					description: "Returns the pre-configured Professional Tax slabs for the given Indian state. Useful for populating the PT config form.",
					parameters: [
						{
							in: "path",
							name: "state",
							required: true,
							schema: { type: "string" },
							description: "State name (e.g. 'Maharashtra', 'Karnataka', 'West Bengal')",
							example: "Maharashtra"
						}
					],
					responses: {
						200: {
							description: "PT slabs for the state",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											data: {
												type: "array",
												items: {
													type: "object",
													properties: {
														upTo:   { type: "number" },
														amount: { type: "number" }
													}
												}
											}
										}
									}
								}
							}
						},
						404: { description: "No built-in slabs for this state" }
					}
				}
			},

			// ─────────────────────────────────────────────────────────────────────────────────────────
			// UNIFIED AUTH
			// ─────────────────────────────────────────────────────────────────────────────────────────

			"/api/auth/login": {
				post: {
					tags: ["Unified Auth"],
					summary: "Unified Login — All Roles",
					description: "Single login endpoint for all user types (Employee, Manager, HR-HR, HR-Admin, HR-Manager, Admin). Detects the role automatically from the credential — there is no separate HR/Admin login URL.\n\nOne credential can match **several** roles (an HR is often also an Employee). The response returns a token+data pair per matched role (`AdminToken`/`AdminData`, `HRtoken`/`HRData`, `EMtoken`/`EMData`), plus `primaryRole` (where to land the user) and `availableRoles` (what they can switch into).\n\n**Multi-tenant (single domain):** for a DEDICATED-DB tenant, send the `X-Tenant-Code` header so this login is verified against that tenant's database. Resolve the code first via POST /api/v1/tenant/resolve-by-identifier (email/mobile) or /resolve (companyCode), then send it here AND on every subsequent request. SHARED/pooled tenants omit the header (unchanged behaviour). **Mobile apps must also send `device` info as before.**\n\n**`isMobile` (client surface):** mobile apps send `true`, web sends `false`. When `true` the Admin and HR surfaces are withheld — `AdminToken`/`HRtoken` are not issued and `availableRoles` contains only `Employee`/`Manager`. An HR or Admin who **also has an Employee profile** under the same email/phone still logs in, but as **Employee only** (`EMData.role` reports the auth role, never the display-only `HR`/`Admin` value). An HR/Admin with **no** linked employee profile gets **403 `isMobileRestricted: true`** — the password was correct, so do not show an \"invalid credentials\" error. Omitting `isMobile` falls back to device presence for older mobile builds.",
					parameters: [{ $ref: "#/components/parameters/TenantCodeHeader" }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["identifier", "password"],
									properties: {
										identifier: { type: "string", description: "Email, employee code, or phone number", example: "john.doe@company.com" },
										password:   { type: "string", format: "password", example: "yourpassword" },
										isMobile:   { type: "boolean", description: "Client surface. Mobile apps send true (Admin/HR surfaces withheld — employees only); web sends false. Omit to fall back to device presence.", example: false },
										device: {
											type: "object",
											description: "Mobile device info (required for mobile apps)",
											properties: {
												deviceId:    { type: "string" },
												deviceModel: { type: "string" },
												deviceName:  { type: "string" },
												osVersion:   { type: "string" }
											}
										}
									}
								}
							}
						}
					},
					responses: {
						200: {
							description: "Login successful. One token+data pair is returned per role the credential matched — a user who is both HR and an Employee gets HRtoken+HRData AND EMtoken+EMData. On a mobile client (`isMobile: true`) the Admin/HR pairs are never present.",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success:        { type: "boolean", example: true },
											message:        { type: "string", example: "Login Successful" },
											type:           { type: "string", example: "UnifiedLogin" },
											primaryRole:    { type: "string", enum: ["Admin", "HR", "Manager", "Employee"], description: "Highest-privilege role matched. Land the user here.", example: "Employee" },
											availableRoles: { type: "array", items: { type: "string" }, description: "Every role this credential can switch into. Admins get all four for preview. On mobile this only ever contains Employee/Manager.", example: ["Employee"] },
											tenantCode:     { type: "string", nullable: true, description: "Echo of the X-Tenant-Code this login routed to. Store it and send it on every later request + the live-location socket handshake. null = shared control plane.", example: null },
											AdminToken:     { type: "string", description: "Admin JWT. Absent unless the Admin role matched. Never returned when isMobile is true." },
											HRtoken:        { type: "string", description: "HR JWT. Absent unless the HR role matched. Never returned when isMobile is true." },
											EMtoken:        { type: "string", description: "Employee/Manager JWT. Absent unless an Employee record matched." },
											AdminData:      { type: "object", description: "Admin profile. Paired with AdminToken." },
											HRData:         { type: "object", description: "HR profile + hasChildren (org has sub-orgs). Paired with HRtoken." },
											EMData: {
												type: "object",
												description: "Employee profile. Paired with EMtoken.",
												properties: {
													employeeID:       { type: "string" },
													organizationID:   { type: "string" },
													location:         { type: "object", nullable: true },
													attendanceConfig: { type: "object", nullable: true },
													role:             { type: "string", description: "When isMobile is true this is the auth role (Employee/Manager only) — the display-only HR/Admin value is normalised away.", example: "Employee" },
													user:             { type: "object" }
												}
											}
										}
									},
									examples: {
										employeeWeb: {
											summary: "Employee — web",
											value: { success: true, message: "Login Successful", type: "UnifiedLogin", primaryRole: "Employee", availableRoles: ["Employee"], tenantCode: null, EMtoken: "eyJ…", EMData: { employeeID: "66f…", role: "Employee" } }
										},
										hrPlusEmployeeWeb: {
											summary: "HR who is also an Employee — web (both roles)",
											value: { success: true, message: "Login Successful", type: "UnifiedLogin", primaryRole: "HR", availableRoles: ["HR", "Employee"], tenantCode: null, HRtoken: "eyJ…", HRData: { hasChildren: false, type: "HRLogin" }, EMtoken: "eyJ…", EMData: { employeeID: "66f…", role: "HR" } }
										},
										hrPlusEmployeeMobile: {
											summary: "HR who is also an Employee — mobile (Employee only)",
											value: { success: true, message: "Login Successful", type: "UnifiedLogin", primaryRole: "Employee", availableRoles: ["Employee"], tenantCode: null, EMtoken: "eyJ…", EMData: { employeeID: "66f…", role: "Employee" } }
										}
									}
								}
							}
						},
						400: {
							description: "Missing identifier/password, missing device info on a mobile request, or invalid credentials (no collection matched).",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean", example: false },
											message: { type: "string", example: "Invalid credentials. Please check your email/phone and password." },
											type:    { type: "string", example: "UnifiedLogin" }
										}
									}
								}
							}
						},
						403: {
							description: "Authenticated but refused. Three distinct cases — branch on the flags, the password was correct in all of them.",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success:             { type: "boolean", example: false },
											type:                { type: "string", example: "UnifiedLogin" },
											message:             { type: "string" },
											isMobileRestricted:  { type: "boolean", description: "Admin/HR credential on a mobile client with no linked Employee profile. Show `message` — do NOT show an invalid-credentials error." },
											blockedRoles:        { type: "array", items: { type: "string" }, description: "Roles withheld on this mobile login, e.g. [\"HR\"]." },
											isDifferentDevice:   { type: "boolean", description: "Mobile Employee/Manager logging in from a device other than the registered one." },
											isDeviceChangePending: { type: "boolean", description: "A Device Change Request is already awaiting approval." }
										}
									},
									examples: {
										mobileRestricted: {
											summary: "HR/Admin on mobile, no employee profile",
											value: { success: false, type: "UnifiedLogin", isMobileRestricted: true, blockedRoles: ["HR"], message: "You are the HR. Please login via Web." }
										},
										differentDevice: {
											summary: "Unrecognised device",
											value: { success: false, type: "UnifiedLogin", isDifferentDevice: true, isDeviceChangePending: false, message: "A different device was detected. Please request access for this new device." }
										},
										deviceNotRegistered: {
											summary: "First login, device pending approval",
											value: { success: false, type: "UnifiedLogin", message: "Device not registered. Approval request sent to Admin/Manager/HR. Please wait for approval." }
										}
									}
								}
							}
						},
						429: { description: "Rate limited — 10 login attempts per identifier per 15 minutes." }
					}
				}
			},

			"/api/auth/impersonate/candidates": {
				get: {
					tags: ["Unified Auth"],
					security: [{ bearerAuth: [] }],
					summary: "Get Impersonation Candidates (Super Admin only)",
					description: "Returns a list of users (by role) that the super admin can impersonate for debugging / support purposes.",
					parameters: [
						{ in: "query", name: "role", schema: { type: "string", enum: ["Employee", "HR-HR", "HR-Admin", "HR-Manager", "Manager"] }, description: "Filter by role" }
					],
					responses: {
						200: { description: "List of impersonatable users" },
						403: { description: "Admin only" }
					}
				}
			},

			"/api/auth/impersonate": {
				post: {
					tags: ["Unified Auth"],
					security: [{ bearerAuth: [] }],
					summary: "Impersonate User (Super Admin only)",
					description: "Issues a short-lived impersonation token for the specified user, allowing the admin to act as that user for debugging.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["userId", "role"],
									properties: {
										userId: { type: "string", description: "Target user's MongoDB _id" },
										role:   { type: "string", enum: ["Employee", "HR-HR", "HR-Admin", "HR-Manager", "Manager"], description: "Target user's role" }
									}
								}
							}
						}
					},
					responses: {
						200: {
							description: "Impersonation token issued",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											token:   { type: "string", description: "Short-lived JWT for impersonation" },
											expiresIn: { type: "string", example: "1h" }
										}
									}
								}
							}
						},
						403: { description: "Admin only" },
						404: { description: "User not found" }
					}
				}
			},

			// ───────────────────────────── VARIABLE PAY (Incentive / Deduction) ─────────────────────────────
			"/api/v1/incentive": {
				get: {
					tags: ["Variable Pay"],
					security: [{ bearerAuth: [] }],
					summary: "List variable-pay records for a period",
					description: "Filters by employee / month / year. Org-scoped (HR sees own org + descendants).",
					parameters: [
						{ in: "query", name: "employeeID", schema: { type: "string" } },
						{ in: "query", name: "month", schema: { type: "integer", minimum: 1, maximum: 12 } },
						{ in: "query", name: "year", schema: { type: "integer" } }
					],
					responses: { 200: { description: "Array of Incentive records" } }
				},
				post: {
					tags: ["Variable Pay"],
					security: [{ bearerAuth: [] }],
					summary: "Create one incentive / deduction (single employee)",
					description: "If spreadMonths ≥ 2 the amount vests across consecutive months; last slice absorbs rounding. Direction is snapshotted from the IncentiveType (credit=adds to pay, debit=subtracts).",
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["employeeID", "incentiveTypeName", "amount", "month", "year"], properties: {
						employeeID: { type: "string" },
						incentiveTypeName: { type: "string", description: "Must resolve in the IncentiveType catalog (own org or system default)" },
						amount: { type: "number", description: "Positive. For recoveries pick a debit-direction type." },
						month: { type: "integer", minimum: 1, maximum: 12 },
						year: { type: "integer" },
						remarks: { type: "string" },
						spreadMonths: { type: "integer", minimum: 1, maximum: 24, description: "Default 1. 2+ creates consecutive monthly records (vesting)." }
					} } } } },
					responses: {
						201: { description: "Incentive(s) created" },
						400: { description: "Invalid amount/period OR unknown incentive type" },
						403: { description: "Not authorized for employee's org" },
						404: { description: "Employee not found" }
					}
				}
			},
			"/api/v1/incentive/bulk": {
				post: {
					tags: ["Variable Pay"],
					security: [{ bearerAuth: [] }],
					summary: "Apply ONE variable-pay type to many employees in one shot",
					description: "All rows share the same type + period. Per-row outcomes returned in data.perRow. Already-existing records for (employee+type+period) are overwritten unless skipExisting=true.",
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["incentiveTypeName", "month", "year", "rows"], properties: {
						incentiveTypeName: { type: "string" },
						month: { type: "integer", minimum: 1, maximum: 12 },
						year: { type: "integer" },
						rows: { type: "array", items: { type: "object", required: ["employeeID", "amount"], properties: { employeeID: { type: "string" }, amount: { type: "number" }, remarks: { type: "string" } } } },
						skipExisting: { type: "boolean", default: false }
					} } } } },
					responses: { 201: { description: "Summary: { created, updated, skipped, failed, perRow[] }" } }
				}
			},
			"/api/v1/incentive/{id}": {
				delete: {
					tags: ["Variable Pay"],
					security: [{ bearerAuth: [] }],
					summary: "Delete one incentive record",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" }, 403: { description: "Not authorized" }, 404: { description: "Not found" } }
				}
			},

			// ───────────────────────────── INCENTIVE TYPE CATALOG (now with direction) ─────────────────────────────
			"/api/v1/incentive-type/all": {
				get: {
					tags: ["Variable Pay"],
					security: [{ bearerAuth: [] }],
					summary: "List all incentive types (admin/HR management view)",
					parameters: [
						{ in: "query", name: "type", schema: { type: "string", enum: ["system"] }, description: "Pass 'system' to fetch only system defaults" },
						{ in: "query", name: "organizationID", schema: { type: "string" } }
					],
					responses: { 200: { description: "Array of IncentiveType records incl. direction ('credit'|'debit')" } }
				}
			},
			"/api/v1/incentive-type/active": {
				get: {
					tags: ["Variable Pay"],
					security: [{ bearerAuth: [] }],
					summary: "List active incentive types visible to the caller's org (picker-facing)",
					responses: { 200: { description: "Active IncentiveType records sorted credits-first" } }
				}
			},
			"/api/v1/incentive-type/create": {
				post: {
					tags: ["Variable Pay"],
					security: [{ bearerAuth: [] }],
					summary: "Create an incentive type",
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["name"], properties: {
						name: { type: "string" },
						description: { type: "string" },
						color: { type: "string" },
						icon: { type: "string" },
						isActive: { type: "boolean", default: true },
						isSystemDefault: { type: "boolean", description: "Admin-only flag. System defaults are visible to every org." },
						isTaxable: { type: "boolean", default: true },
						taxSection: { type: "string", example: "17(1)" },
						direction: { type: "string", enum: ["credit", "debit"], default: "credit", description: "credit=adds to pay, debit=subtracts (Mess Fee, Fine, Recovery etc.)" }
					} } } } },
					responses: { 201: { description: "Created" }, 400: { description: "Duplicate name" } }
				}
			},
			"/api/v1/incentive-type/update": {
				patch: {
					tags: ["Variable Pay"],
					security: [{ bearerAuth: [] }],
					summary: "Update an incentive type (renaming cascades to existing records; direction changes do NOT retro-apply)",
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["typeID"], properties: { typeID: { type: "string" }, UpdatedType: { type: "object" } } } } } },
					responses: { 200: { description: "Updated" }, 403: { description: "Not authorized" }, 404: { description: "Not found" } }
				}
			},
			"/api/v1/incentive-type/delete": {
				delete: {
					tags: ["Variable Pay"],
					security: [{ bearerAuth: [] }],
					summary: "Delete an incentive type (blocked if in use — mark inactive instead)",
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["typeID"], properties: { typeID: { type: "string" } } } } } },
					responses: { 200: { description: "Deleted" }, 400: { description: "In use — mark inactive instead" } }
				}
			},

			// ───────────────────────────── SALARY REVISION (CTC change + approval + mid-month prorate) ─────────────────────────────
			"/api/v1/salary-revision": {
				get: {
					tags: ["Salary Revision"],
					security: [{ bearerAuth: [] }],
					summary: "List salary revisions (filtered)",
					parameters: [
						{ in: "query", name: "employeeID", schema: { type: "string" } },
						{ in: "query", name: "status", schema: { type: "string", enum: ["Pending", "Approved", "Rejected", "Applied"] } },
						{ in: "query", name: "month", schema: { type: "integer", minimum: 1, maximum: 12 } },
						{ in: "query", name: "year", schema: { type: "integer" } }
					],
					responses: { 200: { description: "Array of SalaryRevision records (populated with employee)" } }
				}
			},
			"/api/v1/salary-revision/request": {
				post: {
					tags: ["Salary Revision"],
					security: [{ bearerAuth: [] }],
					summary: "Request a CTC revision (creates Pending record)",
					description: "Snapshots the employee's current salarySets as oldSalarySets + captures newSalarySets + effectiveFrom. Does NOT mutate the live Salary doc until approved.",
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["employeeID", "newSalarySets", "effectiveFrom"], properties: {
						employeeID: { type: "string" },
						newSalarySets: { type: "array", items: { type: "object", required: ["set"], properties: { set: { type: "string", description: "SalarySet _id" }, value: { type: "number" }, amount: { type: "number" } } } },
						effectiveFrom: { type: "string", format: "date", description: "Mid-month dates auto-prorate the hike month at calc time" },
						reason: { type: "string" }
					} } } } },
					responses: {
						201: { description: "Pending revision created" },
						400: { description: "Validation error OR conflict (another Pending/Approved revision for same date)" },
						403: { description: "Not authorized for employee's org" },
						404: { description: "Employee not found" }
					}
				}
			},
			"/api/v1/salary-revision/approve/{id}": {
				patch: {
					tags: ["Salary Revision"],
					security: [{ bearerAuth: [] }],
					summary: "Approve a pending revision (HR-Admin / Admin only)",
					description: "On approval the live Salary doc is overwritten with newSalarySets. The hike month auto-prorates at next calc, and the revision auto-flips to Applied after calc honors it.",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: {
						200: { description: "Approved" },
						400: { description: "Not in Pending state" },
						403: { description: "Not authorized / role not permitted" }
					}
				}
			},
			"/api/v1/salary-revision/reject/{id}": {
				patch: {
					tags: ["Salary Revision"],
					security: [{ bearerAuth: [] }],
					summary: "Reject a pending revision (HR-Admin / Admin only)",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { rejectionReason: { type: "string" } } } } } },
					responses: { 200: { description: "Rejected" }, 400: { description: "Not in Pending state" } }
				}
			},
			"/api/v1/salary-revision/{id}": {
				patch: {
					tags: ["Salary Revision"],
					security: [{ bearerAuth: [] }],
					summary: "Edit a Pending revision (Applied/Rejected revisions are immutable for audit — file a new one instead)",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { newSalarySets: { type: "array", items: { type: "object" } }, effectiveFrom: { type: "string", format: "date" }, reason: { type: "string" } } } } } },
					responses: { 200: { description: "Updated" }, 400: { description: "Applied/Rejected revisions cannot be edited" }, 404: { description: "Revision not found" } }
				},
				delete: {
					tags: ["Salary Revision"],
					security: [{ bearerAuth: [] }],
					summary: "Delete a Pending revision (Approved/Applied/Rejected are immutable for audit)",
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" }, 400: { description: "Not in Pending state" } }
				}
			},

			// ───────────────────────────── SALARY BULK ONBOARD (CTC-driven, dynamic SalarySets) ─────────────────────────────
			"/api/v1/salary-bulk-onboard/template": {
				get: {
					tags: ["Admin - Bulk Imports"],
					security: [{ bearerAuth: [] }],
					summary: "Fetch the data an onboarding template is built from",
					description: "Returns JSON only — org info, every active employee, and each one's own Earning SalarySet resolution (parent-org inherited ones included, each with calcType/defaultValue/hasDefault/existingAmount). The .xlsx itself is built CLIENT-SIDE (BulkSalaryOnboardDialog.jsx, ExcelJS) from this response, one sheet 'Salaries' pre-filled with every active employee. A Flat component with no org-wide default gets an editable per-employee column; Percentage/Formula and defaulted Flat components get a live-formula/reference column.",
					parameters: [
						{ in: "query", name: "organizationID", required: true, schema: { type: "string" } },
						{ in: "query", name: "month", schema: { type: "integer", minimum: 1, maximum: 12 } },
						{ in: "query", name: "year", schema: { type: "integer" } }
					],
					responses: { 200: { description: "{ orgName, month, year, monthLabel, breakupHint, spansMultipleOrgs, componentNamesOrdered, employees[] }" }, 400: { description: "organizationID required" } }
				}
			},
			"/api/v1/salary-bulk-onboard": {
				post: {
					tags: ["Admin - Bulk Imports"],
					security: [{ bearerAuth: [] }],
					summary: "Submit the (client-parsed, possibly edited) onboarding rows — validate (dry-run) or apply",
					description: "The uploaded .xlsx is parsed CLIENT-SIDE, never uploaded as a file — this endpoint only ever receives the resulting structured rows. Two-phase: dryRun=true validates + returns per-row errors AND the rich statutory breakup preview WITHOUT writing. dryRun=false applies (per-row failures don't block other rows). CTC is distributed across active Earning SalarySets using each set's own calcType + defaultValue, or a row's own manualComponents figure for a Flat component with no org-wide default. Parent-org SalarySets are inherited.",
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["rows", "organizationID", "defaultMonth", "defaultYear"], properties: {
						rows: { type: "array", items: { type: "object", properties: {
							identifier: { type: "string", description: "Contact number / Emp Code / Email — matched against the org's active employees" },
							ctc: { type: "string", description: "Monthly CTC; blank/omitted skips this row" },
							bonus: { type: "string", description: "One-time Bonus; blank/omitted = 0" },
							manualComponents: { type: "object", description: "{ [SalarySet name]: amount } — only for Flat components with no org-wide default", additionalProperties: { type: "string" } },
						} } },
						organizationID: { type: "string" },
						defaultMonth: { type: "integer", minimum: 1, maximum: 12 },
						defaultYear: { type: "integer" },
						dryRun: { type: "boolean", default: false, description: "true = validate only, no writes" }
					} } } } },
					responses: {
						200: { description: "Summary + per-row errors (dry-run, with plan[].richBreakup) OR summary + errors (apply)" },
						400: { description: "Missing org / invalid period / no rows / no earning SalarySets configured" },
						403: { description: "Not authorized for this organization" }
					}
				}
			},

			// ─── CONFIG ───────────────────────────────────────────────────────────────────────────────
			"/api/v1/config/enums": {
				get: {
					tags: ["Config"],
					summary: "Get all enum values",
					description: "Returns all enum values used across the system (single source of truth for frontend dropdowns). No authentication required.",
					responses: { 200: { description: "Enum values object keyed by category" } }
				}
			},

			// ─── ATTENDANCE HEATMAP ───────────────────────────────────────────────────────────────────
			"/api/v1/attendance-heatmap/": {
				get: {
					tags: ["Attendance Heatmap"],
					summary: "Get attendance heatmap (HR/Admin)",
					security: [{ bearerAuth: [] }],
					description: "Returns a per-employee daily attendance matrix for the given month. Scoped to the HR/Admin's org hierarchy.",
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "month", required: true, schema: { type: "integer", minimum: 1, maximum: 12 } },
						{ in: "query", name: "year", required: true, schema: { type: "integer" } }
					],
					responses: { 200: { description: "Heatmap data: array of employees with daily status cells" } }
				}
			},

			// ─── BANK FILE EXPORT ─────────────────────────────────────────────────────────────────────
			"/api/v1/bank-file-export/preview": {
				post: {
					tags: ["Bank File Export"],
					summary: "Preview payroll bank transfer entries",
					security: [{ bearerAuth: [] }],
					description: "Preview the employee-wise net pay entries before generating the bank file",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["organizationID", "month", "year"],
									properties: {
										organizationID: { type: "string" },
										month: { type: "integer", minimum: 1, maximum: 12 },
										year: { type: "integer" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Array of bank transfer entries with employee name, account, IFSC, and net pay" },
						400: { description: "No finalized salary records found for the period" }
					}
				}
			},
			"/api/v1/bank-file-export/generate": {
				post: {
					tags: ["Bank File Export"],
					summary: "Generate and download payroll bank file",
					security: [{ bearerAuth: [] }],
					description: "Generate a bank transfer file (CSV/XLSX) for the payroll period. Only includes finalized salary records.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["organizationID", "month", "year"],
									properties: {
										organizationID: { type: "string" },
										month: { type: "integer", minimum: 1, maximum: 12 },
										year: { type: "integer" },
										format: { type: "string", enum: ["csv", "xlsx"], default: "xlsx" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Bank file binary download (CSV or XLSX)" },
						400: { description: "No finalized salary records found" }
					}
				}
			},

			// ─── APP NOTIFICATIONS ────────────────────────────────────────────────────────────────────
			"/api/v1/notifications/": {
				get: {
					tags: ["Notifications"],
					summary: "Get my notifications (HR/Admin)",
					security: [{ bearerAuth: [] }],
					description: "Returns all notifications for the authenticated HR/Admin user including announcements and system alerts",
					responses: { 200: { description: "List of notifications with read status" } }
				},
				post: {
					tags: ["Notifications"],
					summary: "Create a system notification/announcement (Admin)",
					security: [{ bearerAuth: [] }],
					requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } },
					responses: { 201: { description: "Created" } }
				}
			},
			"/api/v1/notifications/admin": {
				get: {
					tags: ["Notifications"],
					summary: "Get all notifications — Admin view",
					security: [{ bearerAuth: [] }],
					description: "Admin-only: view and manage all system announcements and notifications across organizations",
					responses: { 200: { description: "All notifications" } }
				}
			},
			"/api/v1/notifications/read": {
				patch: {
					tags: ["Notifications"],
					summary: "Mark notification as read",
					security: [{ bearerAuth: [] }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { notificationId: { type: "string" } } } } } },
					responses: { 200: { description: "Notification marked as read" } }
				}
			},
			"/api/v1/notifications/read-all": {
				patch: {
					tags: ["Notifications"],
					summary: "Mark all notifications as read",
					security: [{ bearerAuth: [] }],
					responses: { 200: { description: "All notifications marked as read" } }
				}
			},
			"/api/v1/notifications/tours": {
				get: {
					tags: ["Notifications"],
					summary: "Get guided tour completion status",
					security: [{ bearerAuth: [] }],
					description: "Returns which guided tours the authenticated user has completed",
					responses: { 200: { description: "Tour completion map (tourKey → boolean)" } }
				},
				post: {
					tags: ["Notifications"],
					summary: "Mark a guided tour as complete",
					security: [{ bearerAuth: [] }],
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["tourKey"], properties: { tourKey: { type: "string", example: "employee-list" } } } } } },
					responses: { 200: { description: "Tour marked complete" } }
				}
			},
			"/api/v1/notifications/config/{orgID}": {
				get: {
					tags: ["Notifications"],
					summary: "Get notification config for an org (Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "orgID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Notification configuration for the org" } }
				},
				patch: {
					tags: ["Notifications"],
					summary: "Update notification config for an org (Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "orgID", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object", description: "Notification config fields to update" } } } },
					responses: { 200: { description: "Config updated" } }
				}
			},
			"/api/v1/notifications/{id}": {
				patch: {
					tags: ["Notifications"],
					summary: "Update a notification (Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object" } } } },
					responses: { 200: { description: "Notification updated" } }
				},
				delete: {
					tags: ["Notifications"],
					summary: "Delete a notification (Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Notification deleted" } }
				}
			},

			// ─── MOBILE DEVICES (FCM) — consolidated into Device Change Request ──────────────────────
			// FCM tokens are captured via the existing Device Change Request flow. Mobile dev
			// appends 3 new optional fields to that login-time body: fcmToken, fcmPlatform, appVersion.
			// On HR approval the FCM token is copied to Employee.device.fcmToken — push automatically
			// gated by HR approval (security win). No separate /devices/* endpoints.

			"/api/v1/notifications/refresh-fcm-token": {
				post: {
					tags: ["Notifications"],
					summary: "Refresh FCM token on the caller's approved device (mobile-app, per login)",
					security: [{ bearerAuth: [] }],
					description: [
						"Lightweight token-refresh endpoint. Mobile app calls this on:",
						"• Every successful login (so each login refreshes the token, even on already-approved devices)",
						"• AppState foreground transition",
						"• `messaging().onTokenRefresh` callback",
						"",
						"Updates ONLY the FCM-specific fields on the caller's `Employee.device`:",
						"`fcmToken`, `fcmPlatform`, `fcmLastSeenAt`, `appVersion`. Does NOT touch `deviceId`, `model`, `approvedAt` — those are managed by the existing Device Change Request flow.",
						"",
						"Refuses if the device has not been approved by HR/Admin (409) — caller must go through the Device Change Request flow first."
					].join("\n"),
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["fcmToken"],
									properties: {
										fcmToken: { type: "string", description: "FCM token from `messaging().getToken()`", example: "fGdh8...iPMA" },
										fcmPlatform: { type: "string", enum: ["ios", "android", "web"], example: "android" },
										appVersion: { type: "string", example: "2.6.5" }
									}
								}
							}
						}
					},
					responses: {
						200: {
							description: "FCM token refreshed",
							content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean", example: true }, message: { type: "string" } } } } }
						},
						400: { description: "Missing fcmToken or invalid fcmPlatform" },
						401: { description: "Unauthorized — Employee JWT required" },
						404: { description: "Employee not found" },
						409: {
							description: "Device not approved yet — caller must submit a Device Change Request first",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean", example: false },
											message: { type: "string" },
											requiresDeviceRequest: { type: "boolean", description: "True if no device registered" },
											requiresApproval: { type: "boolean", description: "True if device registered but pending approval" }
										}
									}
								}
							}
						}
					}
				}
			},
			"/api/v1/notifications/test-whatsapp": {
				post: {
					tags: ["Notifications"],
					summary: "Send a test WhatsApp message (Admin diagnostic — returns raw Pinnacle response)",
					security: [{ bearerAuth: [] }],
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["to"], properties: { to: { type: "string", description: "Destination phone number, with country code" }, templateName: { type: "string" }, languageCode: { type: "string", default: "en" }, bodyParams: { type: "array", items: { type: "string" } } } } } } },
					responses: { 200: { description: "Raw Pinnacle send response" } }
				}
			},
			"/api/v1/notifications/test-push/{employeeId}": {
				post: {
					tags: ["Notifications"],
					summary: "Send a test push to a specific employee (Admin diagnostic)",
					security: [{ bearerAuth: [] }],
					description: [
						"Admin-only diagnostic. Sends a test FCM push to the specified employee's approved device.",
						"",
						"Returns rich diagnostics even when delivery is skipped, so admin can pinpoint why a push isn't arriving:",
						"• `hasFcmToken` — is Employee.device.fcmToken populated?",
						"• `approved` — has HR approved this device?",
						"• `pushEnabled` / `quietHoursStart` / `quietHoursEnd` — per-device preferences",
						"• `dispatcher` — `{ sent, failed, cleaned, skipped }` from PushDispatcher",
						"",
						"Use this to verify end-to-end FCM wiring after mobile dev's device-change-request flow + your approval."
					].join("\n"),
					parameters: [
						{ in: "path", name: "employeeId", required: true, schema: { type: "string" }, description: "Mongo _id of the target Employee" }
					],
					requestBody: {
						required: false,
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										title: { type: "string", example: "Test Push 🔔", description: "Optional override; defaults to 'Test Push 🔔'" },
										body: { type: "string", example: "Custom message", description: "Optional override; defaults to a greeting using employee's name" },
											imageUrl: { type: "string", example: "https://example.com/logo.png", description: "Optional rich-notification image (Android big-picture + iOS attachment). Falls back to org logo if omitted." },
											iconName: { type: "string", example: "notif_icon", description: "Optional. Android small-icon drawable resource name. Defaults to 'notif_icon' — mobile app must have a monochrome silhouette drawable with this name in android/app/src/main/res/drawable*." },
											color: { type: "string", example: "#667eea", description: "Optional. Android small-icon accent color (hex). Defaults to org's brandPrimary, then '#667eea'." }
									}
								}
							}
						}
					},
					responses: {
						200: {
							description: "Dispatch attempted — see body for outcome + diagnostics",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											message: { type: "string" },
											diagnostics: {
												type: "object",
												properties: {
													employee: { type: "object", properties: { email: { type: "string" }, name: { type: "string" } } },
													hasFcmToken: { type: "boolean" },
													fcmPlatform: { type: "string", nullable: true },
													approved: { type: "boolean" },
													pushEnabled: { type: "boolean" },
													quietHoursStart: { type: "string", nullable: true },
													quietHoursEnd: { type: "string", nullable: true }
												}
											},
											dispatcher: {
												type: "object",
												properties: {
													sent: { type: "integer", description: "Number of tokens FCM successfully delivered to" },
													failed: { type: "integer", description: "Number of tokens that failed delivery" },
													cleaned: { type: "integer", description: "Number of invalid tokens auto-cleared from Employee.device (subset of failed)" },
													skipped: { type: "integer", description: "Number of tokens skipped due to quiet-hours window" },
													failures: {
														type: "array",
														description: "Per-token error details when failed > 0. Common codes: messaging/third-party-auth-error (APNs key issue), messaging/invalid-apns-credentials, messaging/mismatched-credential (bundle id mismatch), messaging/registration-token-not-registered (token expired — auto-cleaned).",
														items: {
															type: "object",
															properties: {
																code: { type: "string", example: "messaging/third-party-auth-error" },
																message: { type: "string", example: "Auth error from APNS or Web Push Service" }
															}
														}
													}
												}
											}
										}
									}
								}
							}
						},
						400: { description: "Missing employeeId" },
						401: { description: "Unauthorized (Admin only)" },
						404: { description: "Employee not found" }
					}
				}
			},

			// ─── KIOSK ────────────────────────────────────────────────────────────────────────────────
			"/api/v1/kiosk/employees": {
				get: {
					tags: ["Kiosk"],
					summary: "Get employees for kiosk display",
					description: "Public endpoint (no auth). Returns the employee list for a kiosk attendance terminal.",
					parameters: [{ in: "query", name: "organizationID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Employee list for kiosk" } }
				}
			},
			"/api/v1/kiosk/mark-attendance": {
				post: {
					tags: ["Kiosk"],
					summary: "Mark attendance via kiosk terminal",
					description: "Public endpoint (no auth). Mark check-in or check-out from a physical kiosk device.",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeID", "action"],
									properties: {
										employeeID: { type: "string" },
										action: { type: "string", enum: ["check-in", "check-out"] },
										kioskID: { type: "string" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Attendance marked successfully" },
						400: { description: "Already checked in/out or invalid state" }
					}
				}
			},

			// ─── EXIT CHECKLIST ───────────────────────────────────────────────────────────────────────
			"/api/v1/exit-checklist/all": {
				get: {
					tags: ["Exit Checklist"],
					summary: "Get all exit checklists (HR/Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }],
					responses: { 200: { description: "List of exit checklists" } }
				}
			},
			"/api/v1/exit-checklist/by-resignation/{resignationId}": {
				get: {
					tags: ["Exit Checklist"],
					summary: "Get exit checklist by resignation ID",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "resignationId", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Exit checklist for the resignation" }, 404: { description: "Not found" } }
				}
			},

			// ─── FULL & FINAL SETTLEMENT ──────────────────────────────────────────────────────────────
			"/api/v1/full-final/my": {
				get: {
					tags: ["Full & Final Settlement"],
					summary: "Get my F&F settlement (Employee)",
					security: [{ bearerAuth: [] }],
					responses: { 200: { description: "Employee's full & final settlement details" } }
				}
			},
			"/api/v1/full-final/all": {
				get: {
					tags: ["Full & Final Settlement"],
					summary: "Get all F&F settlements (HR/Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }],
					responses: { 200: { description: "List of all F&F settlements" } }
				}
			},
			"/api/v1/full-final/by-resignation/{resignationId}": {
				get: {
					tags: ["Full & Final Settlement"],
					summary: "Get F&F settlement by resignation ID",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "resignationId", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "F&F settlement for the resignation" }, 404: { description: "Not found" } }
				}
			},
			"/api/v1/full-final/hold/{id}": {
				patch: {
					tags: ["Full & Final Settlement"],
					summary: "Put F&F settlement on hold",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { reason: { type: "string" } } } } } },
					responses: { 200: { description: "Settlement put on hold" } }
				}
			},

			// ─── ARREARS ──────────────────────────────────────────────────────────────────────────────
			"/api/v1/arrears/": {
				get: {
					tags: ["Arrears"],
					summary: "Get all arrear records (HR/Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "month", schema: { type: "integer" } },
						{ in: "query", name: "year", schema: { type: "integer" } },
						{ in: "query", name: "employeeID", schema: { type: "string" } }
					],
					responses: { 200: { description: "List of arrear records" } }
				}
			},
			"/api/v1/arrears/pending-count": {
				get: {
					tags: ["Arrears"],
					summary: "Get count of pending arrears",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }],
					responses: { 200: { description: "Pending arrear count" } }
				}
			},
			"/api/v1/arrears/manual": {
				post: {
					tags: ["Arrears"],
					summary: "Create a manual arrear",
					security: [{ bearerAuth: [] }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeID", "amount", "month", "year"],
									properties: {
										employeeID: { type: "string" },
										amount: { type: "number" },
										month: { type: "integer", minimum: 1, maximum: 12 },
										year: { type: "integer" },
										reason: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Arrear created" } }
				}
			},
			"/api/v1/arrears/bulk": {
				post: {
					tags: ["Arrears"],
					summary: "Bulk create arrears",
					security: [{ bearerAuth: [] }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										arrears: {
											type: "array",
											items: {
												type: "object",
												properties: {
													employeeID: { type: "string" },
													amount: { type: "number" },
													month: { type: "integer" },
													year: { type: "integer" },
													reason: { type: "string" }
												}
											}
										}
									}
								}
							}
						}
					},
					responses: { 200: { description: "Bulk arrears created" } }
				}
			},
			"/api/v1/arrears/{id}": {
				delete: {
					tags: ["Arrears"],
					summary: "Delete an arrear record",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Arrear deleted" }, 404: { description: "Not found" } }
				}
			},

			// ─── TAX DECLARATION ─────────────────────────────────────────────────────────────────────
			"/api/v1/tax-declaration/save": {
				post: {
					tags: ["Tax Declaration"],
					summary: "Save tax declaration (draft)",
					security: [{ bearerAuth: [] }],
					description: "Save employee's investment declarations as draft for the financial year",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										financialYear: { type: "string", example: "2025-26" },
										declarations: { type: "object", description: "Investment declarations by section (80C, 80D, HRA, etc.)" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Declaration saved as draft" } }
				}
			},
			"/api/v1/tax-declaration/submit": {
				patch: {
					tags: ["Tax Declaration"],
					summary: "Submit tax declaration for HR review",
					security: [{ bearerAuth: [] }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { financialYear: { type: "string", example: "2025-26" } } } } } },
					responses: { 200: { description: "Declaration submitted for review" } }
				}
			},
			"/api/v1/tax-declaration/my/{financialYear}": {
				get: {
					tags: ["Tax Declaration"],
					summary: "Get my tax declaration for a financial year",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "financialYear", required: true, schema: { type: "string" }, example: "2025-26" }],
					responses: { 200: { description: "Employee's tax declaration for the year" } }
				}
			},
			"/api/v1/tax-declaration/submit-proofs": {
				patch: {
					tags: ["Tax Declaration"],
					summary: "Submit investment proofs",
					security: [{ bearerAuth: [] }],
					description: "Submit proof documents for declared investments (document URLs or base64)",
					requestBody: { content: { "application/json": { schema: { type: "object" } } } },
					responses: { 200: { description: "Proofs submitted" } }
				}
			},
			"/api/v1/tax-declaration/window": {
				get: {
					tags: ["Tax Declaration"],
					summary: "Get this org's declaration/proof submission window (open/close dates, late-edit policy)",
					security: [{ bearerAuth: [] }],
					responses: { 200: { description: "{ declarationOpen, proofOpen, openDate, closeDate, proofOpenDate, proofCloseDate, allowLateEdit }" } }
				}
			},
			"/api/v1/tax-declaration/tds-preview": {
				post: {
					tags: ["Tax Declaration"],
					summary: "Preview projected annual TDS for the given (possibly unsaved) declaration data — before submitting",
					security: [{ bearerAuth: [] }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { financialYear: { type: "string", example: "2025-26" }, declarations: { type: "object" } } } } } },
					responses: { 200: { description: "Projected TDS preview" } }
				}
			},
			"/api/v1/tax-declaration/upload-proof/{declarationId}": {
				post: {
					tags: ["Tax Declaration"],
					summary: "Upload a proof document for one declared investment item",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "declarationId", required: true, schema: { type: "string" } }],
					requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object", required: ["file", "itemId"], properties: { file: { type: "string", format: "binary" }, itemId: { type: "string", description: "declarations sub-document _id this proof belongs to" } } } } } },
					responses: { 200: { description: "Proof uploaded" }, 404: { description: "Declaration or item not found" } }
				}
			},
			"/api/v1/tax-declaration/prev-employer": {
				patch: {
					tags: ["Tax Declaration"],
					summary: "Save/update this financial year's previous-employer income (Form 12B) — employee self-service",
					security: [{ bearerAuth: [] }],
					requestBody: { content: { "application/json": { schema: { type: "object", required: ["financialYear"], properties: { financialYear: { type: "string", example: "2025-26" }, employerName: { type: "string" }, grossSalary: { type: "number" }, tdsDeducted: { type: "number" }, monthsWorked: { type: "integer" }, form16Url: { type: "string" } } } } } },
					responses: { 200: { description: "Saved" } }
				},
				delete: {
					tags: ["Tax Declaration"],
					summary: "Remove this financial year's previous-employer income entry",
					security: [{ bearerAuth: [] }],
					requestBody: { content: { "application/json": { schema: { type: "object", required: ["financialYear"], properties: { financialYear: { type: "string", example: "2025-26" } } } } } },
					responses: { 200: { description: "Removed" }, 404: { description: "Declaration not found" } }
				}
			},
			"/api/v1/tax-declaration/verify-prev-employer": {
				patch: {
					tags: ["Tax Declaration"],
					summary: "HR/Admin: verify (or unverify) an employee's previous-employer Form 16 — re-runs TDS reconciliation",
					security: [{ bearerAuth: [] }],
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["declarationId"], properties: { declarationId: { type: "string" }, verified: { type: "boolean" } } } } } },
					responses: { 200: { description: "Verified/unverified" }, 404: { description: "Declaration not found" } }
				}
			},
			"/api/v1/tax-declaration/recalculate-tds": {
				post: {
					tags: ["Tax Declaration"],
					summary: "HR/Admin: manually re-run TDS reconciliation for one employee's financial year",
					security: [{ bearerAuth: [] }],
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["employeeId", "financialYear"], properties: { employeeId: { type: "string" }, financialYear: { type: "string", example: "2025-26" } } } } } },
					responses: { 200: { description: "Reconciliation result" }, 403: { description: "Not authorized for this employee" }, 404: { description: "Employee not found" } }
				}
			},
			"/api/v1/tax-declaration/all": {
				get: {
					tags: ["Tax Declaration"],
					summary: "Get all tax declarations (HR/Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "financialYear", schema: { type: "string", example: "2025-26" } }
					],
					responses: { 200: { description: "All tax declarations" } }
				}
			},
			"/api/v1/tax-declaration/review": {
				patch: {
					tags: ["Tax Declaration"],
					summary: "Review tax declaration (HR/Admin)",
					security: [{ bearerAuth: [] }],
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										declarationId: { type: "string" },
										status: { type: "string", enum: ["Approved", "Rejected"] },
										remarks: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Declaration reviewed" } }
				}
			},
			"/api/v1/tax-declaration/verify-proofs": {
				patch: {
					tags: ["Tax Declaration"],
					summary: "Verify investment proofs (HR/Admin)",
					security: [{ bearerAuth: [] }],
					requestBody: { content: { "application/json": { schema: { type: "object" } } } },
					responses: { 200: { description: "Proofs verified" } }
				}
			},

			// ─── REIMBURSEMENT ────────────────────────────────────────────────────────────────────────
			// Status flow: Draft → Submitted → Manager Approved → HR Approved / Admin Approved → Settled
			//              (any stage can transition to Rejected). Settled is set by SalaryCalculation
			//              when the approved reimbursement is paid out via payroll.
			"/api/v1/reimbursement/create": {
				post: {
					tags: ["Reimbursement"],
					summary: "Create reimbursement claim (Draft)",
					description: "Employee creates a new reimbursement in Draft status. `category` is the NAME of an active ReimbursementCategory (system default or scoped to the employee's org).",
					security: [{ bearerAuth: [] }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["category", "title", "amount", "description", "expenseDate"],
									properties: {
										category:    { type: "string", example: "Travel",      description: "Category NAME — must exist in ReimbursementCategory for the employee's org or as a system default" },
										title:       { type: "string", example: "Client visit cab fare" },
										amount:      { type: "number", minimum: 0, example: 1450 },
										description: { type: "string", example: "Round trip Uber from office to client site (Gurgaon → Delhi → office)" },
										expenseDate: { type: "string", format: "date", example: "2026-05-12" },
										proofUrls:   { type: "array", items: { type: "string", format: "uri" }, example: ["https://cdn.digitalbrandai.com/proofs/abc.pdf"] }
									}
								}
							}
						}
					},
					responses: {
						201: { description: "Draft created" },
						400: { description: "Missing required field, or category not configured for this org" },
						404: { description: "Employee not found" }
					}
				}
			},
			"/api/v1/reimbursement/update/{id}": {
				patch: {
					tags: ["Reimbursement"],
					summary: "Update a Draft reimbursement",
					description: "Only the owning employee can update, and only while the claim is in Draft status. Any field omitted is left unchanged.",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										category:    { type: "string" },
										title:       { type: "string" },
										amount:      { type: "number", minimum: 0 },
										description: { type: "string" },
										expenseDate: { type: "string", format: "date" },
										proofUrls:   { type: "array", items: { type: "string", format: "uri" } }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Reimbursement updated" },
						400: { description: "Not in Draft status, or category invalid for this org" },
						403: { description: "Not the owner of this reimbursement" },
						404: { description: "Reimbursement not found" }
					}
				}
			},
			"/api/v1/reimbursement/submit/{id}": {
				patch: {
					tags: ["Reimbursement"],
					summary: "Submit a Draft for approval",
					description: "Transitions Draft → Submitted, stamps `submittedAt`, and notifies primary manager(s) (matrix managers get FYI). If an active EXPENSE_CLAIM workflow exists for the org, it is initiated instead of the legacy manager→HR flow.",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: {
						200: { description: "Submitted for approval" },
						400: { description: "Not in Draft status" },
						403: { description: "Not the owner of this reimbursement" },
						404: { description: "Reimbursement not found" }
					}
				}
			},
			"/api/v1/reimbursement/my": {
				get: {
					tags: ["Reimbursement"],
					summary: "List my reimbursement claims",
					description: "Returns the caller's reimbursements across all statuses, sorted newest first. Optional `status` / `category` filters.",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "status",   schema: { type: "string", enum: ["Draft", "Submitted", "Manager Approved", "HR Approved", "Admin Approved", "Settled", "Rejected"] } },
						{ in: "query", name: "category", schema: { type: "string" }, description: "Filter by category name" }
					],
					responses: { 200: { description: "Caller's reimbursements" } }
				}
			},
			"/api/v1/reimbursement/{id}": {
				delete: {
					tags: ["Reimbursement"],
					summary: "Delete a Draft reimbursement",
					description: "Only the owning employee can delete, and only while the claim is in Draft. Submitted/approved claims cannot be deleted — they must be rejected instead.",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: {
						200: { description: "Deleted" },
						400: { description: "Not in Draft status" },
						403: { description: "Not the owner of this reimbursement" },
						404: { description: "Reimbursement not found" }
					}
				}
			},
			"/api/v1/reimbursement/manager-action/{id}": {
				patch: {
					tags: ["Reimbursement"],
					summary: "Manager approve / reject a Submitted reimbursement",
					description: "Only the **primary** reporting manager of the employee can act. Matrix (dotted-line) managers may view the claim via `/team` but receive 403 here. On approve, sets status → 'Manager Approved'. On reject, sets status → 'Rejected'. `approvedAmount` defaults to the claimed `amount` if not supplied.",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["action"],
									properties: {
										action:          { type: "string", enum: ["approve", "reject"], description: "Lowercase. Anything else returns 400." },
										approvedAmount:  { type: "number", minimum: 0, description: "Only used when action='approve'. Defaults to the claimed amount." },
										remarks:         { type: "string", description: "Manager remarks (approve path)" },
										rejectionReason: { type: "string", description: "Reason (reject path)" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Manager action applied" },
						400: { description: "Bad action, or claim not in 'Submitted' status" },
						403: { description: "Caller is matrix-only OR not a manager of this employee" },
						404: { description: "Reimbursement or employee not found" }
					}
				}
			},
			"/api/v1/reimbursement/team": {
				get: {
					tags: ["Reimbursement"],
					summary: "List team reimbursements (Manager view)",
					description: "Returns Submitted/Manager Approved/HR Approved/Settled/Rejected claims of the manager's direct + matrix reports. Each row carries `isMatrixOnly: boolean` so the UI can hide approve/reject buttons for matrix rows.",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "status",   schema: { type: "string", enum: ["Submitted", "Manager Approved", "HR Approved", "Admin Approved", "Settled", "Rejected"] }, description: "Default: all non-Draft statuses" },
						{ in: "query", name: "category", schema: { type: "string" } }
					],
					responses: { 200: { description: "Team reimbursements (each row tagged with isMatrixOnly)" } }
				}
			},
			"/api/v1/reimbursement/hr-action/{id}": {
				patch: {
					tags: ["Reimbursement"],
					summary: "HR / Admin approve or reject a reimbursement",
					description: "Acts on claims in 'Manager Approved' OR 'Submitted' (when no manager layer exists). On approve, status becomes 'HR Approved' or 'Admin Approved' depending on the caller's role; that claim is then eligible to be Settled by the next SalaryCalculation. **'Paid' is not a valid action here** — settlement happens automatically through payroll.",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["action"],
									properties: {
										action:          { type: "string", enum: ["approve", "reject"], description: "Lowercase. Anything else returns 400." },
										approvedAmount:  { type: "number", minimum: 0, description: "Final amount payable (defaults to existing approvedAmount or original amount)" },
										remarks:         { type: "string" },
										rejectionReason: { type: "string" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Action applied; status set to {Role} Approved or Rejected" },
						400: { description: "Bad action or claim not in 'Manager Approved' / 'Submitted'" },
						404: { description: "Reimbursement not found" }
					}
				}
			},
			"/api/v1/reimbursement/all": {
				get: {
					tags: ["Reimbursement"],
					summary: "List all reimbursements (HR / Admin)",
					description: "Scoped to the caller's org + descendant orgs (Admin sees everything). Sorted newest first.",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "status",     schema: { type: "string", enum: ["Draft", "Submitted", "Manager Approved", "HR Approved", "Admin Approved", "Settled", "Rejected"] } },
						{ in: "query", name: "category",   schema: { type: "string" } },
						{ in: "query", name: "employeeID", schema: { type: "string" }, description: "Filter to a single employee" }
					],
					responses: { 200: { description: "All reimbursements visible to the caller" } }
				}
			},
			"/api/v1/reimbursement/create-for-employee": {
				post: {
					tags: ["Reimbursement"],
					summary: "Create reimbursement on behalf of an employee (Manager / HR / Admin)",
					description: "Lets a Manager/HR/Admin file a reimbursement for someone else (e.g. employee handed over the receipts). The claim **skips the creator's approval tier** and lands pre-approved at that level:\n\n| Creator | Resulting Status         | Approver fields stamped |\n|---------|--------------------------|--------------------------|\n| Manager | `Manager Approved`       | managerApprovedBy/Name/At + managerRemarks |\n| HR      | `HR Approved`            | hrApprovedBy/Name/Role='HR' + hrApprovedAt + hrRemarks |\n| Admin   | `Admin Approved`         | hrApprovedBy/Name/Role='Admin' + hrApprovedAt + hrRemarks |\n\n**Scope enforcement (server-side):**\n- Manager → employee must be in `resolveManagedEmployeeIDs(req.EMid).allIDs` (primary + matrix + team — handles cross-org reports).\n- HR → employee's `organizationID` must be in `req.scopeOrganizationIDs`.\n- Admin → no restriction.\n\nAlways stamps audit fields `createdOnBehalfBy`, `createdOnBehalfByName`, `createdOnBehalfByRole` on the record. The reimbursement's `organizationID` is derived from the employee — body value (if any) is ignored. `category` is matched by NAME against the employee's org ReimbursementCategory list (or system defaults).",
					security: [{ bearerAuth: [] }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeID", "category", "title", "amount", "description", "expenseDate"],
									properties: {
										employeeID:     { type: "string", description: "Employee the claim is being filed for. Subject to scope check above." },
										category:       { type: "string", example: "Travel", description: "Category NAME — must exist in ReimbursementCategory for the employee's org (or be a system default)." },
										title:          { type: "string", example: "Client visit cab fare" },
										amount:         { type: "number", minimum: 1, example: 1500 },
										approvedAmount: { type: "number", minimum: 0, description: "Optional. Defaults to `amount` since the creator is approving on creation. Cannot exceed `amount`." },
										description:    { type: "string", minLength: 10 },
										expenseDate:    { type: "string", format: "date", description: "Date the expense was incurred. Must not be in the future." },
										proofUrls:      { type: "array", items: { type: "string" }, description: "Optional list of bill/receipt URLs." }
									}
								}
							}
						}
					},
					responses: {
						201: { description: "Reimbursement created and auto-approved at the creator's tier" },
						400: { description: "Missing required fields or invalid category" },
						403: { description: "Employee is outside the creator's scope (Manager/HR), or caller is not Manager/HR/Admin" },
						404: { description: "Employee not found" }
					}
				}
			},

			// ─── REIMBURSEMENT CATEGORY ───────────────────────────────────────────────────────────────
			// System defaults (organizationID=null, isSystemDefault=true) are visible to every org.
			// Org-scoped categories live under a specific organizationID and roll up via org hierarchy
			// when listing — see buildOrgScope in the controller.
			"/api/v1/reimbursement-category/all": {
				get: {
					tags: ["Reimbursement Category"],
					summary: "List all reimbursement categories (HR / Admin)",
					description: "Returns categories including inactive ones. Scope: `?type=system` returns only system defaults; Admin without an org param sees everything; otherwise scoped to `organizationID` query param (or caller's org) + hierarchy descendants + system defaults.",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "type",           schema: { type: "string", enum: ["system"] }, description: "Pass 'system' to fetch only system defaults" },
						{ in: "query", name: "organizationID", schema: { type: "string" }, description: "Org to scope the list to (defaults to caller's org)" }
					],
					responses: {
						200: { description: "Matching categories" },
						400: { description: "Organization ID missing for non-Admin caller" }
					}
				}
			},
			"/api/v1/reimbursement-category/active": {
				get: {
					tags: ["Reimbursement Category"],
					summary: "List active categories available for new claims",
					description: "Used by the employee 'new claim' form. Returns active categories visible to the caller's org (own + ancestors per hierarchy) plus all system defaults. Open to Employee/Manager/HR/Admin tokens.",
					security: [{ bearerAuth: [] }],
					responses: {
						200: { description: "Active categories visible to the caller" },
						400: { description: "Caller has no org and is not Admin" }
					}
				}
			},
			"/api/v1/reimbursement-category/create": {
				post: {
					tags: ["Reimbursement Category"],
					summary: "Create reimbursement category (HR / Admin)",
					description: "Only Admin can create system defaults (`isSystemDefault: true`). Non-Admin callers always create an org-scoped category bound to their own org. Names must be unique within the scope (system-default OR per-org).",
					security: [{ bearerAuth: [] }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["name"],
									properties: {
										name:                { type: "string", example: "Travel" },
										description:         { type: "string", example: "Domestic and local travel expenses" },
										color:               { type: "string", example: "#2563eb", description: "Hex color for the category badge" },
										icon:                { type: "string", example: "Plane",   description: "Lucide icon name rendered by the frontend" },
										isActive:            { type: "boolean", default: true },
										isSystemDefault:     { type: "boolean", default: false, description: "Admin-only. Non-Admin attempts are silently coerced to false." },
										isTaxable:           { type: "boolean", default: false, description: "If true, settled amounts are added to taxable gross (TDS applies)" },
										includeInSalaryCalc: { type: "boolean", default: true,  description: "If false, the claim is paid outside payroll and never appears in the payslip" }
									}
								}
							}
						}
					},
					responses: {
						201: { description: "Category created" },
						400: { description: "Name missing or duplicate within the scope" }
					}
				}
			},
			"/api/v1/reimbursement-category/update": {
				patch: {
					tags: ["Reimbursement Category"],
					summary: "Update reimbursement category (HR / Admin)",
					description: "Non-Admin callers can only update categories belonging to their own org. Renaming a category cascades the new name onto every existing Reimbursement record that referenced the old name (so history stays consistent).",
					security: [{ bearerAuth: [] }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["categoryID"],
									properties: {
										categoryID:       { type: "string" },
										UpdatedCategory: {
											type: "object",
											description: "Partial — only supplied fields are updated",
											properties: {
												name:                { type: "string" },
												description:         { type: "string" },
												color:               { type: "string" },
												icon:                { type: "string" },
												isActive:            { type: "boolean" },
												isTaxable:           { type: "boolean" },
												includeInSalaryCalc: { type: "boolean" }
											}
										}
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Category updated" },
						400: { description: "categoryID missing" },
						403: { description: "Non-Admin trying to update another org's category" },
						404: { description: "Category not found" }
					}
				}
			},
			"/api/v1/reimbursement-category/delete": {
				delete: {
					tags: ["Reimbursement Category"],
					summary: "Delete reimbursement category (HR / Admin)",
					description: "Blocks deletion when any existing reimbursement record references this category — for system defaults this check spans all orgs. Non-Admin callers can only delete their own org's categories.",
					security: [{ bearerAuth: [] }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["categoryID"],
									properties: { categoryID: { type: "string" } }
								}
							}
						}
					},
					responses: {
						200: { description: "Category deleted" },
						400: { description: "categoryID missing, or category is in use by existing reimbursements" },
						403: { description: "Non-Admin trying to delete another org's category" },
						404: { description: "Category not found" }
					}
				}
			},

			// ─── APPROVAL WORKFLOW ────────────────────────────────────────────────────────────────────
			"/api/v1/workflow/create": {
				post: {
					tags: ["Approval Workflow"],
					summary: "Create approval workflow (Admin)",
					security: [{ bearerAuth: [] }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["name", "entityType", "steps"],
									properties: {
										name: { type: "string" },
										entityType: { type: "string", description: "Entity this workflow applies to (Leave, Loan, Reimbursement, etc.)" },
										steps: {
											type: "array",
											items: {
												type: "object",
												properties: {
													stepName: { type: "string" },
													approverRole: { type: "string" },
													approverID: { type: "string" }
												}
											}
										}
									}
								}
							}
						}
					},
					responses: { 200: { description: "Workflow created" } }
				}
			},
			"/api/v1/workflow/all": {
				get: {
					tags: ["Approval Workflow"],
					summary: "Get all approval workflows",
					security: [{ bearerAuth: [] }],
					responses: { 200: { description: "List of all approval workflows" } }
				}
			},
			"/api/v1/workflow/get/{id}": {
				get: {
					tags: ["Approval Workflow"],
					summary: "Get approval workflow by ID",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Workflow details" }, 404: { description: "Not found" } }
				}
			},
			"/api/v1/workflow/update/{id}": {
				patch: {
					tags: ["Approval Workflow"],
					summary: "Update approval workflow (Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object" } } } },
					responses: { 200: { description: "Workflow updated" } }
				}
			},
			"/api/v1/workflow/delete/{id}": {
				delete: {
					tags: ["Approval Workflow"],
					summary: "Delete approval workflow (Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Workflow deleted" } }
				}
			},
			"/api/v1/workflow/my-pending": {
				get: {
					tags: ["Approval Workflow"],
					summary: "Get my pending approvals",
					security: [{ bearerAuth: [] }],
					description: "Returns all pending workflow approval instances assigned to the authenticated user",
					responses: { 200: { description: "Pending approvals list" } }
				}
			},
			"/api/v1/workflow/action/{instanceId}": {
				post: {
					tags: ["Approval Workflow"],
					summary: "Take action on a workflow instance (Approve / Reject)",
					description: "Caller must be one of the CURRENT stage's resolved reviewers (`getStageReviewers`) or Admin — 403 otherwise. Pass `currentLevel` (the level the caller is currently looking at) as a query param to guard against a race with another co-reviewer: if the instance has already advanced past that level, this returns 409 instead of silently acting on the wrong stage. `action` is case-sensitive and must be exactly `APPROVE` or `REJECT` — any other value is treated as a REJECT server-side.",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "path", name: "instanceId", required: true, schema: { type: "string" } },
						{ in: "query", name: "currentLevel", required: false, schema: { type: "integer" }, description: "The `currentLevel` value from the instance/inbox item you're acting on. Recommended on every call — without it, the race-condition check is skipped." }
					],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["action"],
									properties: {
										action: { type: "string", enum: ["APPROVE", "REJECT"], description: "Exact uppercase strings only." },
										remarks: { type: "string" }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Action applied — workflow advances to next stage, or closes (Approved/Rejected) if this was the last stage" },
						403: { description: "Caller is not an authorized reviewer for the CURRENT stage (and isn't Admin)" },
						404: { description: "Workflow instance not found" },
						409: { description: "Stage already processed by someone else — `currentLevel` sent no longer matches the instance's current level" }
					}
				}
			},
			"/api/v1/workflow/undo/{instanceId}": {
				post: {
					tags: ["Approval Workflow"],
					summary: "Undo/recall your own most recent action on a workflow instance",
					description: "Only the reviewer who took the literal last action (or Admin, no time limit) may undo it, only if nobody has acted since, and only within 15 minutes of acting for a non-Admin. If that action had finalized the instance (Approved/Rejected), side effects on the target record (e.g. Leave balance/attendance) are reversed first and the stage reopens for a fresh decision. If undoing an Approved Leave whose month's salary is already locked, this returns 409 with `requiresConfirmation:true` the first time — resubmit with `acknowledgeLockedSalary:true` to proceed anyway.",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "instanceId", required: true, schema: { type: "string" } }],
					requestBody: {
						required: false,
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										acknowledgeLockedSalary: { type: "boolean", description: "Set true to proceed after a 409 requiresConfirmation response about an already-locked salary month." }
									}
								}
							}
						}
					},
					responses: {
						200: { description: "Action undone — the request is open for review again" },
						400: { description: "Nothing to undo, undo window (15 min) expired, or a System (auto-skip/escalation) action can't be undone" },
						403: { description: "Not the reviewer who took the last action (and isn't Admin)" },
						404: { description: "Workflow instance not found" },
						409: { description: "requiresConfirmation — undoing this would affect an already-locked salary month; resubmit with acknowledgeLockedSalary:true" }
					}
				}
			},
			"/api/v1/workflow/instance/{id}": {
				get: {
					tags: ["Approval Workflow"],
					summary: "Get workflow instance by ID",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Workflow instance with step history" } }
				}
			},
			"/api/v1/workflow/instance-by-target": {
				get: {
					tags: ["Approval Workflow"],
					summary: "Get workflow instance by target entity",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "targetID", required: true, schema: { type: "string" } },
						{ in: "query", name: "entityType", required: true, schema: { type: "string" } }
					],
					responses: { 200: { description: "Active workflow instance for the target entity" } }
				}
			},

			// ─── UNIFIED APPROVAL INBOX ───────────────────────────────────────────────────────────────
			"/api/v1/approvals/inbox": {
				get: {
					tags: ["Unified Approval Inbox"],
					summary: "Get the caller's Approval Inbox (all modules, one list)",
					description: [
						"Read-only aggregation across 9 sources — Leave, Reimbursement, Regularization (Attendance),",
						"Visit Report, General Request, Profile Update, Loan, Salary Revision, Resignation, and any",
						"Custom Workflow instance (`module:\"Workflow\"`) the caller is a resolved reviewer for.",
						"Manager gets team-scope items (their primary + matrix subordinates) automatically merged",
						"with anything they hold a module permission for (e.g. LEAVE_APPROVE) — no separate call needed.",
						"",
						"Pass `module` to fetch one source only (real DB-level pagination + accurate `total`); omit it",
						"(or pass `module=All`) to get every source merged and sorted by `requestedOn` descending",
						"(capped at 300 docs per source before the merge, then paginated in-memory).",
						"",
						"**Each returned item's `reviewMode` tells you how to act on it:**",
						"- `\"inline\"` — safe to Approve/Reject directly from this list. Call that module's OWN",
						"  approve/reject endpoint (see the `module` value below) — this inbox endpoint is read-only",
						"  and has no approve/reject action of its own.",
						"- `\"deeplink\"` — Loan, Salary Revision, and Resignation. These aren't a plain binary",
						"  approve/reject (Loan approval sets disbursement terms, Salary Revision adjusts the CTC",
						"  structure, Resignation is a multi-stage acknowledge→accept→relieve lifecycle) — open",
						"  `deeplinkPath` in a WebView/browser instead of building an inline action for these three."
					].join("\n"),
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "module", required: false, schema: { type: "string", enum: ["All", "Leave", "Reimbursement", "Regularization", "VisitReport", "GeneralRequest", "ProfileUpdate", "Loan", "SalaryRevision", "Resignation", "Workflow"] }, description: "Omit or 'All' to merge every source." },
						{ in: "query", name: "search", required: false, schema: { type: "string" }, description: "Matches requester name, employee code, or the item's summary line." },
						{ in: "query", name: "organizationID", required: false, schema: { type: "string" }, description: "Narrow to this org + its descendants. Can only NARROW the caller's own access scope, never widen it." },
						{ in: "query", name: "department", required: false, schema: { type: "string" }, description: "Narrow to this department + its descendants." },
						{ in: "query", name: "page", required: false, schema: { type: "integer", default: 1 } },
						{ in: "query", name: "limit", required: false, schema: { type: "integer", default: 20, maximum: 100 } }
					],
					responses: {
						200: {
							description: "Paginated, merged approval items",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											data: {
												type: "array",
												items: {
													type: "object",
													properties: {
														_id: { type: "string" },
														module: { type: "string", enum: ["Leave", "Reimbursement", "Regularization", "VisitReport", "GeneralRequest", "ProfileUpdate", "Loan", "SalaryRevision", "Resignation", "Workflow"] },
														moduleLabel: { type: "string" },
														requester: {
															type: "object",
															properties: {
																_id: { type: "string" }, firstname: { type: "string" }, lastname: { type: "string" },
																empCode: { type: "string" }, photo: { type: "string" }
															}
														},
														requestedOn: { type: "string", format: "date-time" },
														summary: { type: "string", description: "One-line human summary, e.g. \"Casual Leave · 11/9/2026 – 12/9/2026\"." },
														details: {
															type: "array",
															items: { type: "object", properties: { label: { type: "string" }, value: { type: "string" } } },
															description: "Full field breakdown for a detail/review view — richer than `summary`."
														},
														reviewMode: { type: "string", enum: ["inline", "deeplink"] },
														deeplinkPath: { type: "string", description: "Frontend web route for this item, e.g. /dashboard/leaves. Mobile: only meaningful if opening a WebView." },
														workflowInstanceID: { type: "string", nullable: true, description: "Set only when this specific request is routed through the Approval Workflow engine (org opted in for this event type). When set, approving/rejecting it (via the module's own endpoint) is undo-able via POST /api/v1/workflow/undo/{workflowInstanceID}." },
														currentLevel: { type: "integer", description: "Only present when module=\"Workflow\" — the stage number to pass back as `currentLevel` when calling POST /api/v1/workflow/action/{_id}." },
														coReviewerCount: { type: "integer", description: "How many OTHER reviewers can also act on this right now (e.g. 2 reporting managers). Informational only — the server's 409 race check is the real guard, not this number." }
													}
												}
											},
											pagination: {
												type: "object",
												properties: { page: { type: "integer" }, limit: { type: "integer" }, total: { type: "integer" }, pages: { type: "integer" } }
											}
										}
									}
								}
							}
						}
					}
				}
			},
			"/api/v1/approvals/counts": {
				get: {
					tags: ["Unified Approval Inbox"],
					summary: "Get per-module pending counts (for the Inbox's filter-chip badges)",
					description: "Same access scope and `organizationID`/`department` filters as GET /api/v1/approvals/inbox, but returns only counts — used to render the \"All 43 · Leave 32 · Reimbursement 1 · ...\" chip row without fetching every item.",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "organizationID", required: false, schema: { type: "string" } },
						{ in: "query", name: "department", required: false, schema: { type: "string" } }
					],
					responses: {
						200: {
							description: "Counts per module + total",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											data: {
												type: "object",
												properties: {
													Leave: { type: "integer" }, Reimbursement: { type: "integer" }, Regularization: { type: "integer" },
													VisitReport: { type: "integer" }, GeneralRequest: { type: "integer" }, ProfileUpdate: { type: "integer" },
													Loan: { type: "integer" }, SalaryRevision: { type: "integer" }, Resignation: { type: "integer" },
													Workflow: { type: "integer" }, total: { type: "integer" }
												}
											}
										}
									}
								}
							}
						}
					}
				}
			},

			// ─── TEMPLATE MANAGEMENT ──────────────────────────────────────────────────────────────────
			"/api/v1/template/variables/registry": {
				get: {
					tags: ["Template Management"],
					summary: "Get available template variable registry",
					security: [{ bearerAuth: [] }],
					description: "Returns all variables available for use in document templates ({{employee.name}}, {{salary.ctc}}, etc.)",
					responses: { 200: { description: "Variable registry grouped by category" } }
				}
			},
			"/api/v1/template/create": {
				post: {
					tags: ["Template Management"],
					summary: "Create a document template",
					security: [{ bearerAuth: [] }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["name", "type", "content"],
									properties: {
										name: { type: "string" },
										type: { type: "string", description: "Template type (Offer Letter, Appointment Letter, Experience Letter, etc.)" },
										content: { type: "string", description: "HTML content with {{variable}} placeholders" },
										description: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Template created in Draft status" } }
				}
			},
			"/api/v1/template/all": {
				get: {
					tags: ["Template Management"],
					summary: "Get all templates",
					security: [{ bearerAuth: [] }],
					responses: { 200: { description: "List of all templates with version info" } }
				}
			},
			"/api/v1/template/{templateID}": {
				get: {
					tags: ["Template Management"],
					summary: "Get template by ID",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "templateID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Template details" }, 404: { description: "Not found" } }
				}
			},
			"/api/v1/template/update/{templateID}": {
				patch: {
					tags: ["Template Management"],
					summary: "Update template content (creates new version)",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "templateID", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object" } } } },
					responses: { 200: { description: "Template updated — a new version is created" } }
				}
			},
			"/api/v1/template/publish/{templateID}": {
				patch: {
					tags: ["Template Management"],
					summary: "Publish template (Admin/HR-Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "templateID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Template published and available for document generation" } }
				}
			},
			"/api/v1/template/archive/{templateID}": {
				patch: {
					tags: ["Template Management"],
					summary: "Archive template",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "templateID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Template archived" } }
				}
			},
			"/api/v1/template/delete/{templateID}": {
				delete: {
					tags: ["Template Management"],
					summary: "Delete template",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "templateID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Template deleted" } }
				}
			},
			"/api/v1/template/{templateID}/versions": {
				get: {
					tags: ["Template Management"],
					summary: "Get version history for a template",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "templateID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "List of all versions with timestamps" } }
				}
			},
			"/api/v1/template/{templateID}/rollback/{versionNumber}": {
				post: {
					tags: ["Template Management"],
					summary: "Rollback template to a previous version",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "path", name: "templateID", required: true, schema: { type: "string" } },
						{ in: "path", name: "versionNumber", required: true, schema: { type: "integer" } }
					],
					responses: { 200: { description: "Template rolled back to specified version" } }
				}
			},

			// ─── TEMPLATE GENERATE ────────────────────────────────────────────────────────────────────
			"/api/v1/template/generate/preview": {
				post: {
					tags: ["Template Management"],
					summary: "Preview generated document",
					security: [{ bearerAuth: [] }],
					description: "Render a document by resolving template variables for a specific employee — returns HTML preview",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["templateID", "employeeID"],
									properties: {
										templateID: { type: "string" },
										employeeID: { type: "string" },
										overrides: { type: "object", description: "Optional variable value overrides" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Rendered HTML preview" } }
				}
			},
			"/api/v1/template/generate/generate": {
				post: {
					tags: ["Template Management"],
					summary: "Generate and save document (PDF)",
					security: [{ bearerAuth: [] }],
					description: "Generate a final PDF document, save it, and attach to the employee record",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["templateID", "employeeID"],
									properties: {
										templateID: { type: "string" },
										employeeID: { type: "string" },
										overrides: { type: "object" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Document generated and saved; returns document ID and URL" } }
				}
			},
			"/api/v1/template/generate/resolve-variables": {
				post: {
					tags: ["Template Management"],
					summary: "Resolve template variables for an employee",
					security: [{ bearerAuth: [] }],
					description: "Returns the resolved values of all variables for a given employee without rendering",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										templateID: { type: "string" },
										employeeID: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Resolved variable values map" } }
				}
			},
			"/api/v1/template/generate/documents/employee/{employeeID}": {
				get: {
					tags: ["Template Management"],
					summary: "Get all generated documents for an employee",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "employeeID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "List of generated documents with metadata" } }
				}
			},
			"/api/v1/template/generate/documents/{documentID}": {
				get: {
					tags: ["Template Management"],
					summary: "Get a generated document by ID",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "documentID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Document details or binary download" } }
				}
			},

			// ─── SYSTEM SETTINGS ──────────────────────────────────────────────────────────────────────
			"/api/v1/system-settings/permissions/seed": {
				post: {
					tags: ["System Settings"],
					summary: "Seed default permissions (Admin)",
					security: [{ bearerAuth: [] }],
					responses: { 200: { description: "Default permissions seeded into registry" } }
				}
			},
			"/api/v1/system-settings/roles/seed-defaults": {
				post: {
					tags: ["System Settings"],
					summary: "Seed default roles (Admin)",
					security: [{ bearerAuth: [] }],
					responses: { 200: { description: "Default roles seeded" } }
				}
			},
			"/api/v1/system-settings/permissions/all": {
				get: {
					tags: ["System Settings"],
					summary: "Get all permissions in registry",
					security: [{ bearerAuth: [] }],
					responses: { 200: { description: "Full permissions registry" } }
				}
			},
			"/api/v1/system-settings/permissions/create": {
				post: {
					tags: ["System Settings"],
					summary: "Create a permission (Admin)",
					security: [{ bearerAuth: [] }],
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["name", "module"], properties: { name: { type: "string" }, description: { type: "string" }, module: { type: "string" } } } } } },
					responses: { 200: { description: "Permission created" } }
				}
			},
			"/api/v1/system-settings/permissions/update/{id}": {
				patch: {
					tags: ["System Settings"],
					summary: "Update a permission (Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object" } } } },
					responses: { 200: { description: "Permission updated" } }
				}
			},
			"/api/v1/system-settings/permissions/delete/{id}": {
				delete: {
					tags: ["System Settings"],
					summary: "Delete a permission (Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Permission deleted" } }
				}
			},
			"/api/v1/system-settings/roles/create": {
				post: {
					tags: ["System Settings"],
					summary: "Create a custom role",
					security: [{ bearerAuth: [] }],
					requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["name"], properties: { name: { type: "string" }, description: { type: "string" } } } } } },
					responses: { 200: { description: "Role created" } }
				}
			},
			"/api/v1/system-settings/roles/update/{id}": {
				patch: {
					tags: ["System Settings"],
					summary: "Update a custom role",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object" } } } },
					responses: { 200: { description: "Role updated" } }
				}
			},
			"/api/v1/system-settings/roles/delete/{id}": {
				delete: {
					tags: ["System Settings"],
					summary: "Delete a custom role",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Role deleted" } }
				}
			},
			"/api/v1/system-settings/roles/all": {
				get: {
					tags: ["System Settings"],
					summary: "Get all custom roles",
					security: [{ bearerAuth: [] }],
					responses: { 200: { description: "All custom roles with their permissions" } }
				}
			},
			"/api/v1/system-settings/assign-permissions": {
				post: {
					tags: ["System Settings"],
					summary: "Assign permissions to a role or user",
					security: [{ bearerAuth: [] }],
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										targetId: { type: "string" },
										targetType: { type: "string", enum: ["Role", "User"] },
										permissions: { type: "array", items: { type: "string" }, description: "Permission IDs to assign" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Permissions assigned" } }
				}
			},
			"/api/v1/system-settings/my-sidebar": {
				get: {
					tags: ["System Settings"],
					summary: "Get my sidebar configuration",
					security: [{ bearerAuth: [] }],
					description: "Returns the sidebar navigation config for the authenticated user based on their role and permissions",
					responses: { 200: { description: "Sidebar menu config" } }
				}
			},
			"/api/v1/system-settings/my-permissions": {
				get: {
					tags: ["System Settings"],
					summary: "Get my permissions",
					security: [{ bearerAuth: [] }],
					responses: { 200: { description: "Authenticated user's effective permissions" } }
				}
			},
			"/api/v1/system-settings/user-permissions/{userId}": {
				get: {
					tags: ["System Settings"],
					summary: "Get permissions for a specific user (Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "userId", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "User's permissions" } }
				}
			},
			"/api/v1/system-settings/assignments/{userId}": {
				get: {
					tags: ["System Settings"],
					summary: "Get permission assignments for a user",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "userId", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Permission assignments for the user" } }
				}
			},
			"/api/v1/system-settings/apply-auto-rules/{userId}/{userModel}": {
				post: {
					tags: ["System Settings"],
					summary: "Apply auto-permission rules for a user (Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "path", name: "userId", required: true, schema: { type: "string" } },
						{ in: "path", name: "userModel", required: false, schema: { type: "string" }, description: "Model name (Employee, HR, etc.) — optional" }
					],
					responses: { 200: { description: "Auto rules applied" } }
				}
			},
			"/api/v1/system-settings/rules": {
				get: {
					tags: ["System Settings"],
					summary: "Get all auto-permission rules",
					security: [{ bearerAuth: [] }],
					responses: { 200: { description: "Auto-permission rules list" } }
				},
				post: {
					tags: ["System Settings"],
					summary: "Create auto-permission rule (Admin)",
					security: [{ bearerAuth: [] }],
					requestBody: { content: { "application/json": { schema: { type: "object" } } } },
					responses: { 200: { description: "Rule created" } }
				}
			},
			"/api/v1/system-settings/rules/{id}": {
				delete: {
					tags: ["System Settings"],
					summary: "Delete an auto-permission rule (Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Rule deleted" } }
				}
			},
			"/api/v1/system-settings/auth-logs": {
				get: {
					tags: ["System Settings"],
					summary: "Get authentication logs (Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "userId", schema: { type: "string" } },
						{ in: "query", name: "startDate", schema: { type: "string", format: "date" } },
						{ in: "query", name: "endDate", schema: { type: "string", format: "date" } }
					],
					responses: { 200: { description: "Authentication logs" } }
				}
			},
			"/api/v1/system-settings/assignments/by-role/{roleId}": {
				get: {
					tags: ["System Settings"],
					summary: "Get all users assigned to a specific role",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "roleId", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Users assigned to the role" } }
				}
			},

			// ─── COMP-OFF REQUEST ─────────────────────────────────────────────────────────────────────

			// ─── HR REPORTS ───────────────────────────────────────────────────────────────────────────
			"/api/v1/hr-reports/wfh-od-summary": {
				get: {
					tags: ["HR Reports"],
					summary: "WFH / OD summary report",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "month", schema: { type: "integer" } },
						{ in: "query", name: "year", schema: { type: "integer" } }
					],
					responses: { 200: { description: "WFH and OD request summary" } }
				}
			},
			"/api/v1/hr-reports/overtime-report": {
				get: {
					tags: ["HR Reports"],
					summary: "Overtime report",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "month", schema: { type: "integer" } },
						{ in: "query", name: "year", schema: { type: "integer" } }
					],
					responses: { 200: { description: "Overtime hours per employee" } }
				}
			},
			"/api/v1/hr-reports/early-going": {
				get: {
					tags: ["HR Reports"],
					summary: "Early going / early check-out report",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "month", schema: { type: "integer" } },
						{ in: "query", name: "year", schema: { type: "integer" } }
					],
					responses: { 200: { description: "Employees leaving early, count and trend" } }
				}
			},
			"/api/v1/hr-reports/wfh-office-ratio": {
				get: {
					tags: ["HR Reports"],
					summary: "WFH vs office ratio report",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "month", schema: { type: "integer" } },
						{ in: "query", name: "year", schema: { type: "integer" } }
					],
					responses: { 200: { description: "Percentage of WFH vs office days per employee" } }
				}
			},
			"/api/v1/hr-reports/regularization-report": {
				get: {
					tags: ["HR Reports"],
					summary: "Regularization report",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "month", schema: { type: "integer" } },
						{ in: "query", name: "year", schema: { type: "integer" } }
					],
					responses: { 200: { description: "Regularization request volume and approval stats" } }
				}
			},
			"/api/v1/hr-reports/lop-analysis": {
				get: {
					tags: ["HR Reports"],
					summary: "LOP (Loss of Pay) analysis",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "month", schema: { type: "integer" } },
						{ in: "query", name: "year", schema: { type: "integer" } }
					],
					responses: { 200: { description: "LOP days and salary impact per employee" } }
				}
			},

			// ─── DEPUTATION ───────────────────────────────────────────────────────────────────────────
			"/api/v1/deputation/": {
				get: {
					tags: ["Deputation"],
					summary: "Get all deputations (HR/Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }],
					responses: { 200: { description: "List of all active and past deputations" } }
				}
			},

			// ─── GENERATE REQUEST ─────────────────────────────────────────────────────────────────────
			"/api/v1/generate-request/all": {
				get: {
					tags: ["Generate Request"],
					summary: "Get all generate requests (HR/Admin)",
					security: [{ bearerAuth: [] }],
					responses: { 200: { description: "All generate requests" } }
				}
			},
			"/api/v1/generate-request/{requestID}": {
				get: {
					tags: ["Generate Request"],
					summary: "Get a generate request by ID (HR/Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "requestID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Request details" }, 404: { description: "Not found" } }
				}
			},
			"/api/v1/generate-request/update-request-status": {
				patch: {
					tags: ["Generate Request"],
					summary: "Update request status (HR/Admin)",
					security: [{ bearerAuth: [] }],
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										requestID: { type: "string" },
										status: { type: "string", enum: ["Pending", "Approved", "Rejected", "Completed"] }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Status updated" } }
				}
			},
			"/api/v1/generate-request/bulk-update-status": {
				patch: {
					tags: ["Generate Request"],
					summary: "Bulk update request statuses (HR/Admin)",
					security: [{ bearerAuth: [] }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { requestIDs: { type: "array", items: { type: "string" } }, status: { type: "string" } } } } } },
					responses: { 200: { description: "Bulk status updated" } }
				}
			},

			// ─── DASHBOARD ────────────────────────────────────────────────────────────────────────────
			"/api/v1/dashboard/HR-dashboard": {
				get: {
					tags: ["Dashboard"],
					summary: "Get HR dashboard data",
					security: [{ bearerAuth: [] }],
					description: "Returns key HR metrics: headcount, pending requests, today's attendance, recent joiners, leave summary, etc.",
					parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }],
					responses: { 200: { description: "HR dashboard summary data" } }
				}
			},

			// ─── JOB GRADE ────────────────────────────────────────────────────────────────────────────
			"/api/v1/job-grade/create": {
				post: {
					tags: ["Job Grade"],
					summary: "Create a job grade",
					security: [{ bearerAuth: [] }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["name"],
									properties: {
										name: { type: "string" },
										description: { type: "string" },
										minSalary: { type: "number" },
										maxSalary: { type: "number" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Job grade created" } }
				}
			},
			"/api/v1/job-grade/all": {
				get: {
					tags: ["Job Grade"],
					summary: "Get all job grades",
					security: [{ bearerAuth: [] }],
					responses: { 200: { description: "List of all job grades" } }
				}
			},
			"/api/v1/job-grade/{jobGradeID}": {
				get: {
					tags: ["Job Grade"],
					summary: "Get a job grade by ID",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "jobGradeID", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Job grade details" }, 404: { description: "Not found" } }
				}
			},
			"/api/v1/job-grade/update": {
				patch: {
					tags: ["Job Grade"],
					summary: "Update a job grade",
					security: [{ bearerAuth: [] }],
					requestBody: { content: { "application/json": { schema: { type: "object" } } } },
					responses: { 200: { description: "Job grade updated" } }
				}
			},
			"/api/v1/job-grade/delete": {
				delete: {
					tags: ["Job Grade"],
					summary: "Delete a job grade",
					security: [{ bearerAuth: [] }],
					requestBody: { content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" } } } } } },
					responses: { 200: { description: "Job grade deleted" } }
				}
			},

			// ─── HOLIDAY ──────────────────────────────────────────────────────────────────────────────

			// ─── MANAGER (Additional Routes) ──────────────────────────────────────────────────────────
			"/api/v1/manager/team/leave-calendar": {
				get: {
					tags: ["Manager"],
					summary: "Get team leave calendar",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "month", schema: { type: "integer", minimum: 1, maximum: 12 } },
						{ in: "query", name: "year", schema: { type: "integer" } }
					],
					responses: { 200: { description: "Team leave calendar for the month" } }
				}
			},
			"/api/v1/manager/team/leave-balances": {
				get: {
					tags: ["Manager"],
					summary: "Get leave balances for all team members",
					security: [{ bearerAuth: [] }],
					responses: { 200: { description: "Leave balances for each team member by leave type" } }
				}
			},
			"/api/v1/manager/team/attendance-heatmap": {
				get: {
					tags: ["Manager"],
					summary: "Get team attendance heatmap",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "month", schema: { type: "integer", minimum: 1, maximum: 12 } },
						{ in: "query", name: "year", schema: { type: "integer" } }
					],
					responses: { 200: { description: "Daily attendance heatmap for the manager's team" } }
				}
			},
			"/api/v1/manager/delegations": {
				get: {
					tags: ["Manager"],
					summary: "Get my delegations",
					security: [{ bearerAuth: [] }],
					description: "List all approval delegations the manager has created or received",
					responses: { 200: { description: "Delegation list" } }
				},
				post: {
					tags: ["Manager"],
					summary: "Create an approval delegation",
					security: [{ bearerAuth: [] }],
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										delegateTo: { type: "string", description: "Employee ID to delegate approvals to" },
										startDate: { type: "string", format: "date" },
										endDate: { type: "string", format: "date" },
										scope: { type: "string", description: "Scope of delegation (Leave, All, etc.)" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Delegation created" } }
				}
			},
			"/api/v1/manager/delegations/{id}": {
				patch: {
					tags: ["Manager"],
					summary: "Update a delegation",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: { type: "object" } } } },
					responses: { 200: { description: "Delegation updated" } }
				},
				delete: {
					tags: ["Manager"],
					summary: "Delete a delegation",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Delegation deleted" } }
				}
			},
			"/api/v1/manager/probation/review": {
				post: {
					tags: ["Manager", "Probation"],
					summary: "Submit probation review (Manager)",
					security: [{ bearerAuth: [] }],
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										probationId: { type: "string" },
										rating: { type: "number", minimum: 1, maximum: 5 },
										comments: { type: "string" },
										recommendation: { type: "string", enum: ["Confirm", "Extend", "Terminate"] }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Probation review submitted" } }
				}
			},
			"/api/v1/manager/separation/initiate": {
				post: {
					tags: ["Manager", "Resignation"],
					summary: "Initiate employee separation (Manager)",
					security: [{ bearerAuth: [] }],
					description: "Manager-initiated separation workflow for termination or mutual separation",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeID", "separationType"],
									properties: {
										employeeID: { type: "string" },
										separationType: { type: "string", enum: ["Termination", "Mutual Separation"] },
										reason: { type: "string" },
										lastWorkingDate: { type: "string", format: "date" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Separation initiated" } }
				}
			},

			// ─── EMPLOYEE (Additional Routes) ─────────────────────────────────────────────────────────
			"/api/v1/employee/all-employees-ids": {
				get: {
					tags: ["Employee Operations"],
					summary: "Get lightweight employee ID list",
					security: [{ bearerAuth: [] }],
					description: "Returns employee ID + name pairs — lightweight endpoint for populating dropdowns",
					parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }],
					responses: { 200: { description: "Array of { _id, firstname, lastname, empCode }" } }
				}
			},
			"/api/v1/employee/all-leave-balances": {
				get: {
					tags: ["Employee Operations"],
					summary: "Get leave balances for all employees (HR/Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }],
					responses: { 200: { description: "Leave balance summary for all employees" } }
				}
			},
			"/api/v1/employee/{employeeID}/leave-balance": {
				put: {
					tags: ["Employee Operations"],
					summary: "Update leave balance for a specific employee",
					security: [{ bearerAuth: [] }],
					parameters: [{ in: "path", name: "employeeID", required: true, schema: { type: "string" } }],
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										leaveTypeId: { type: "string" },
										balance: { type: "number" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Leave balance updated" } }
				}
			},

			// ─── INCENTIVE (Additional Routes) ────────────────────────────────────────────────────────
			"/api/v1/incentive/": {
				get: {
					tags: ["Variable Pay"],
					summary: "Get all incentive records (HR/Admin)",
					security: [{ bearerAuth: [] }],
					parameters: [
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "employeeID", schema: { type: "string" } },
						{ in: "query", name: "month", schema: { type: "integer" } },
						{ in: "query", name: "year", schema: { type: "integer" } }
					],
					responses: { 200: { description: "List of incentive records" } }
				},
				post: {
					tags: ["Variable Pay"],
					summary: "Create a single incentive record (HR/Admin)",
					security: [{ bearerAuth: [] }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeID", "incentiveTypeId", "amount", "month", "year"],
									properties: {
										employeeID: { type: "string" },
										incentiveTypeId: { type: "string" },
										amount: { type: "number" },
										month: { type: "integer", minimum: 1, maximum: 12 },
										year: { type: "integer" },
										remarks: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Incentive record created" } }
				}
			},

			/* ================= EMPLOYEE REPORT ================= */
			"/api/v1/employee-report/bulk-summary": {
				get: {
					tags: ["Employee Report"],
					security: [{ bearerAuth: [] }],
					summary: "360° report summary for multiple employees or a whole org, across a date range",
					parameters: [
						{ in: "query", name: "employeeIds", schema: { type: "string" }, description: "Comma-separated employee IDs (use this OR organizationID+allInOrg)" },
						{ in: "query", name: "allInOrg", schema: { type: "string", enum: ["1", "true"] } },
						{ in: "query", name: "organizationID", schema: { type: "string" } },
						{ in: "query", name: "fromMonth", schema: { type: "integer", minimum: 1, maximum: 12 } },
						{ in: "query", name: "fromYear", schema: { type: "integer" } },
						{ in: "query", name: "toMonth", schema: { type: "integer", minimum: 1, maximum: 12 } },
						{ in: "query", name: "toYear", schema: { type: "integer" } },
					],
					responses: { 200: { description: "Bulk summary" } }
				}
			},
			"/api/v1/employee-report/profile/{employeeId}": {
				get: {
					tags: ["Employee Report"],
					security: [{ bearerAuth: [] }],
					summary: "Employee Profile",
					description: "Returns the employee's bio, current role details, active shift assignment, and YTD salary summary for the current calendar year.",
					parameters: [
						{ in: "path", name: "employeeId", required: true, schema: { type: "string" }, description: "MongoDB ObjectId of the employee" }
					],
					responses: {
						200: {
							description: "Profile data",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean", example: true },
											data: {
												type: "object",
												properties: {
													employee: { type: "object", description: "Employee document with populated department, designation, org, jobGrade" },
													currentShift: { type: "object", nullable: true, description: "Active EmployeeShift record with populated shift details" },
													ytdSummary: {
														type: "object",
														properties: {
															year: { type: "integer", example: 2025 },
															monthsProcessed: { type: "integer", example: 8 },
															totalPaid: { type: "number", example: 480000 },
															totalGross: { type: "number", example: 520000 },
															totalDeductions: { type: "number", example: 40000 }
														}
													}
												}
											}
										}
									}
								}
							}
						},
						403: { description: "Not authorized for this employee's organization" },
						404: { description: "Employee not found" }
					}
				}
			},

			"/api/v1/employee-report/salary/{employeeId}": {
				get: {
					tags: ["Employee Report"],
					security: [{ bearerAuth: [] }],
					summary: "Salary History",
					description: "Month-wise payroll records for the employee within the given period. Includes gross, deductions, net payable, reimbursements, arrears, and salary revision info. Sorted newest first.",
					parameters: [
						{ in: "path",  name: "employeeId", required: true,  schema: { type: "string" } },
						{ in: "query", name: "fromMonth",  required: false, schema: { type: "integer", minimum: 1, maximum: 12, example: 1 },  description: "Start month (1-12). Default: 1" },
						{ in: "query", name: "fromYear",   required: false, schema: { type: "integer", example: 2025 }, description: "Start year. Default: current year" },
						{ in: "query", name: "toMonth",    required: false, schema: { type: "integer", minimum: 1, maximum: 12, example: 12 }, description: "End month (1-12). Default: current month" },
						{ in: "query", name: "toYear",     required: false, schema: { type: "integer", example: 2025 }, description: "End year. Default: current year" }
					],
					responses: {
						200: {
							description: "Salary records with period totals",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											data: {
												type: "array",
												items: {
													type: "object",
													properties: {
														month: { type: "integer", example: 5 },
														year:  { type: "integer", example: 2025 },
														grossSalary:          { type: "number" },
														totalDeductions:      { type: "number" },
														finalPayableSalary:   { type: "number" },
														presentDays:          { type: "integer" },
														lopDays:              { type: "integer" },
														reimbursementAmount:  { type: "number" },
														arrearAmount:         { type: "number" },
														isHold:               { type: "boolean" },
														revisionInfo: {
															type: "object",
															nullable: true,
															properties: {
																oldCTC:       { type: "number" },
																newCTC:       { type: "number" },
																effectiveFrom: { type: "string", format: "date" },
																daysAtOld:    { type: "integer" },
																daysAtNew:    { type: "integer" }
															}
														}
													}
												}
											},
											meta: {
												type: "object",
												properties: {
													records: { type: "integer" },
													totals: {
														type: "object",
														properties: {
															totalGross:      { type: "number" },
															totalDeductions: { type: "number" },
															totalNet:        { type: "number" },
															totalOTPay:      { type: "number" }
														}
													}
												}
											}
										}
									}
								}
							}
						},
						403: { description: "Not authorized" },
						404: { description: "Employee not found" }
					}
				}
			},

			"/api/v1/employee-report/attendance/{employeeId}": {
				get: {
					tags: ["Employee Report"],
					security: [{ bearerAuth: [] }],
					summary: "Monthly Attendance Summary",
					description: "Month-wise attendance breakdown. Uses SalaryCalculation as the authoritative source for processed months (`source: 'payroll'`). Falls back to raw Attendance punch count for unprocessed months (`source: 'raw'`).",
					parameters: [
						{ in: "path",  name: "employeeId", required: true,  schema: { type: "string" } },
						{ in: "query", name: "fromMonth",  required: false, schema: { type: "integer", minimum: 1, maximum: 12 }, description: "Default: 1" },
						{ in: "query", name: "fromYear",   required: false, schema: { type: "integer" }, description: "Default: current year" },
						{ in: "query", name: "toMonth",    required: false, schema: { type: "integer", minimum: 1, maximum: 12 }, description: "Default: current month" },
						{ in: "query", name: "toYear",     required: false, schema: { type: "integer" }, description: "Default: current year" }
					],
					responses: {
						200: {
							description: "Monthly attendance rows + totals",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											data: {
												type: "array",
												items: {
													type: "object",
													properties: {
														month:            { type: "integer" },
														year:             { type: "integer" },
														source:           { type: "string", enum: ["payroll", "raw"] },
														totalWorkingDays: { type: "integer", nullable: true },
														presentDays:      { type: "integer" },
														absentDays:       { type: "integer", nullable: true },
														leaveDays:        { type: "integer", nullable: true },
														lopDays:          { type: "integer", nullable: true },
														weeklyOffs:       { type: "integer", nullable: true },
														holidays:         { type: "integer", nullable: true },
														overtimeHours:    { type: "number",  nullable: true }
													}
												}
											},
											meta: {
												type: "object",
												properties: {
													totals: {
														type: "object",
														properties: {
															totalPresent:  { type: "integer" },
															totalAbsent:   { type: "integer" },
															totalLOP:      { type: "integer" },
															totalOTHours:  { type: "number" }
														}
													}
												}
											}
										}
									}
								}
							}
						},
						403: { description: "Not authorized" },
						404: { description: "Employee not found" }
					}
				}
			},

			"/api/v1/employee-report/daily-log/{employeeId}": {
				get: {
					tags: ["Employee Report"],
					security: [{ bearerAuth: [] }],
					summary: "Daily Attendance Log",
					description: "Day-by-day punch in/out log for a single month. For payroll-processed months uses `SalaryCalculation.attendanceDetails` for computed status (Present / Absent / Leave / LOP / Weekly Off / Holiday). For live/unprocessed months falls back to raw Attendance records. Every calendar day in the month is returned.",
					parameters: [
						{ in: "path",  name: "employeeId", required: true,  schema: { type: "string" } },
						{ in: "query", name: "month", required: false, schema: { type: "integer", minimum: 1, maximum: 12, example: 5 },  description: "Month (1-12). Default: current month" },
						{ in: "query", name: "year",  required: false, schema: { type: "integer", example: 2025 }, description: "Year. Default: current year" }
					],
					responses: {
						200: {
							description: "Array of daily log rows + month summary",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											data: {
												type: "array",
												items: {
													type: "object",
													properties: {
														date:        { type: "string", format: "date", example: "2025-05-01" },
														dayName:     { type: "string", example: "Thu" },
														status:      { type: "string", enum: ["Present", "Absent", "Leave", "Half Day", "LOP", "Weekly Off", "Holiday", "No Record"] },
														source:      { type: "string", enum: ["payroll", "raw"] },
														checkIn:     { type: "string", format: "date-time", nullable: true },
														checkOut:    { type: "string", format: "date-time", nullable: true },
														workMinutes: { type: "integer", nullable: true, description: "Total worked minutes (checkOut - checkIn)" },
														remarks:     { type: "string",  nullable: true }
													}
												}
											},
											meta: {
												type: "object",
												properties: {
													month:   { type: "integer" },
													year:    { type: "integer" },
													source:  { type: "string", enum: ["payroll", "raw"] },
													summary: {
														type: "object",
														properties: {
															present:   { type: "integer" },
															absent:    { type: "integer" },
															lop:       { type: "integer" },
															leave:     { type: "integer" },
															weeklyOff: { type: "integer" },
															holiday:   { type: "integer" }
														}
													}
												}
											}
										}
									}
								}
							}
						},
						403: { description: "Not authorized" },
						404: { description: "Employee not found" }
					}
				}
			},

			"/api/v1/employee-report/leaves/{employeeId}": {
				get: {
					tags: ["Employee Report"],
					security: [{ bearerAuth: [] }],
					summary: "Leave Balances & History",
					description: "Returns current leave balances (from the Employee document), comp-off balance, and the full leave transaction history for the specified year.",
					parameters: [
						{ in: "path",  name: "employeeId", required: true,  schema: { type: "string" } },
						{ in: "query", name: "year",   required: false, schema: { type: "integer", example: 2025 }, description: "Filter transactions by year. Omit to get all-time." },
						{ in: "query", name: "status", required: false, schema: { type: "string", enum: ["Pending", "Approved", "Rejected", "Cancelled"] }, description: "Filter transactions by status" }
					],
					responses: {
						200: {
							description: "Leave balances + transaction history",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											data: {
												type: "object",
												properties: {
													balances: {
														type: "array",
														items: {
															type: "object",
															properties: {
																leaveType: { type: "object", properties: { name: { type: "string" }, isPaid: { type: "boolean" } } },
																balance:   { type: "number" },
																taken:     { type: "number" }
															}
														}
													},
													compOffBalance: { type: "number" },
													transactions: {
														type: "array",
														items: {
															type: "object",
															properties: {
																leaveType:  { type: "object" },
																startdate:  { type: "string", format: "date" },
																enddate:    { type: "string", format: "date" },
																totalDays:  { type: "number" },
																status:     { type: "string" },
																reason:     { type: "string" }
															}
														}
													}
												}
											},
											meta: {
												type: "object",
												properties: {
													totalTransactions: { type: "integer" },
													statusCounts: { type: "object" }
												}
											}
										}
									}
								}
							}
						},
						403: { description: "Not authorized" },
						404: { description: "Employee not found" }
					}
				}
			},

			"/api/v1/employee-report/statutory/{employeeId}": {
				get: {
					tags: ["Employee Report"],
					security: [{ bearerAuth: [] }],
					summary: "Statutory Contributions (PF / ESI / PT / TDS)",
					description: "Month-wise statutory contributions extracted from SalaryCalculation records. Returns both employee deductions and employer contributions for PF, ESI, Professional Tax, and TDS.",
					parameters: [
						{ in: "path",  name: "employeeId", required: true,  schema: { type: "string" } },
						{ in: "query", name: "fromMonth",  required: false, schema: { type: "integer", minimum: 1, maximum: 12, example: 1 },  description: "Default: 1" },
						{ in: "query", name: "fromYear",   required: false, schema: { type: "integer", example: 2025 }, description: "Default: current year" },
						{ in: "query", name: "toMonth",    required: false, schema: { type: "integer", minimum: 1, maximum: 12, example: 12 }, description: "Default: current month" },
						{ in: "query", name: "toYear",     required: false, schema: { type: "integer", example: 2025 }, description: "Default: current year" }
					],
					responses: {
						200: {
							description: "Statutory rows per month + period totals",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											data: {
												type: "array",
												items: {
													type: "object",
													properties: {
														month:                   { type: "integer" },
														year:                    { type: "integer" },
														grossSalary:             { type: "number" },
														pfEmployee:              { type: "number" },
														pfEmployer:              { type: "number" },
														pfAdminCharges:          { type: "number" },
														pfEDLI:                  { type: "number" },
														esiEmployee:             { type: "number" },
														esiEmployer:             { type: "number" },
														esiExempt:               { type: "boolean" },
														pt:                      { type: "number" },
														tds:                     { type: "number" },
														totalEmployeeStatutory:  { type: "number" },
														totalEmployerStatutory:  { type: "number" },
														effectiveTaxRegime:      { type: "string", enum: ["old", "new"] }
													}
												}
											},
											meta: {
												type: "object",
												properties: {
													records: { type: "integer" },
													totals: {
														type: "object",
														properties: {
															pfEmployee:             { type: "number" },
															pfEmployer:             { type: "number" },
															esiEmployee:            { type: "number" },
															esiEmployer:            { type: "number" },
															pt:                     { type: "number" },
															tds:                    { type: "number" },
															totalEmployeeStatutory: { type: "number" },
															totalEmployerStatutory: { type: "number" }
														}
													}
												}
											}
										}
									}
								}
							}
						},
						403: { description: "Not authorized" },
						404: { description: "Employee not found" }
					}
				}
			},

			"/api/v1/employee-report/shifts/{employeeId}": {
				get: {
					tags: ["Employee Report"],
					security: [{ bearerAuth: [] }],
					summary: "Shift Assignment History",
					description: "Full shift assignment history for the employee from joining to present. Sorted newest first. The currently active assignment has `effectiveTo: null`.",
					parameters: [
						{ in: "path", name: "employeeId", required: true, schema: { type: "string" } }
					],
					responses: {
						200: {
							description: "All shift assignments",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											data: {
												type: "array",
												items: {
													type: "object",
													properties: {
														shiftID: {
															type: "object",
															properties: {
																shiftName:  { type: "string" },
																startTime:  { type: "string", example: "09:00" },
																endTime:    { type: "string", example: "18:00" }
															}
														},
														assignmentType: { type: "string" },
														effectiveFrom:  { type: "string", format: "date" },
														effectiveTo:    { type: "string", format: "date", nullable: true }
													}
												}
											},
											meta: { type: "object", properties: { total: { type: "integer" } } }
										}
									}
								}
							}
						},
						403: { description: "Not authorized" },
						404: { description: "Employee not found" }
					}
				}
			},

			"/api/v1/employee-report/journey/{employeeId}": {
				get: {
					tags: ["Employee Report"],
					security: [{ bearerAuth: [] }],
					summary: "Employment Journey",
					description: "Complete employment journey — all transfers, promotions, demotions, and org/department/designation changes from the TransferHistory collection. Returns current state and full history sorted newest first.",
					parameters: [
						{ in: "path", name: "employeeId", required: true, schema: { type: "string" } }
					],
					responses: {
						200: {
							description: "Current state + transfer history",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: { type: "boolean" },
											data: {
												type: "object",
												properties: {
													currentState: { type: "object", description: "Employee's current org/dept/designation/jobGrade" },
													transfers: {
														type: "array",
														items: {
															type: "object",
															properties: {
																transferDate:         { type: "string", format: "date" },
																transferType:         { type: "string", enum: ["Lateral", "Promotion", "Demotion", "Deputation", "Repatriation"] },
																fromOrganizationID:   { type: "object", properties: { name: { type: "string" } } },
																toOrganizationID:     { type: "object", properties: { name: { type: "string" } } },
																fromDepartment:       { type: "object", properties: { name: { type: "string" } } },
																toDepartment:         { type: "object", properties: { name: { type: "string" } } },
																fromDesignation:      { type: "object", properties: { name: { type: "string" } } },
																toDesignation:        { type: "object", properties: { name: { type: "string" } } },
																previousSalarySnapshot: { type: "number", nullable: true },
																transferredByName:    { type: "string" },
																reason:               { type: "string", nullable: true }
															}
														}
													}
												}
											},
											meta: { type: "object", properties: { totalTransfers: { type: "integer" } } }
										}
									}
								}
							}
						},
						403: { description: "Not authorized" },
						404: { description: "Employee not found" }
					}
				}
			},

			/* ================= ADMIN — DASHBOARD & HR VERIFY (newly documented) ================= */
			"/api/v1/admin/dashboard-stats": {
				get: {
					tags: ["Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Get cross-org dashboard stats (Admin/HR)",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/admin/hr/{id}/verify": {
				patch: {
					tags: ["Admin - HR Management"],
					security: [{ bearerAuth: [] }],
					summary: "Mark an HR account as verified (Admin only)",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Verified" }, 404: { description: "HR not found" } }
				}
			},

			/* ================= DEPARTMENT TREE / DESCENDANTS ================= */
			"/api/v1/department/tree": {
				get: {
					tags: ["Department"],
					security: [{ bearerAuth: [] }],
					summary: "Get department hierarchy tree for current org scope",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/department/descendants/{departmentID}": {
				get: {
					tags: ["Department"],
					security: [{ bearerAuth: [] }],
					summary: "Get all descendant departments under a node (incl. self)",
					parameters: [{ name: "departmentID", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},

			/* ================= DESIGNATION TREE / DESCENDANTS ================= */
			"/api/v1/designation/tree": {
				get: {
					tags: ["Designation"],
					security: [{ bearerAuth: [] }],
					summary: "Get designation hierarchy tree for current org scope",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/designation/descendants/{designationID}": {
				get: {
					tags: ["Designation"],
					security: [{ bearerAuth: [] }],
					summary: "Get all descendant designations under a node (incl. self)",
					parameters: [{ name: "designationID", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},

			/* ================= ATTENDANCE — SINGLE RECORD ================= */
			"/api/v1/attendance/{attendanceID}": {
				get: {
					tags: ["Attendance - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Get a single attendance record",
					parameters: [{ name: "attendanceID", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" }, 404: { description: "Not found" } }
				},
				delete: {
					tags: ["Attendance - Admin"],
					security: [{ bearerAuth: [] }],
					summary: "Delete an attendance record (HR/Admin)",
					parameters: [{ name: "attendanceID", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" }, 404: { description: "Not found" } }
				}
			},

			/* ================= RESIGNATION — HR/MANAGER INITIATE ================= */
			"/api/v1/resignation/initiate": {
				post: {
					tags: ["Resignation"],
					security: [{ bearerAuth: [] }],
					summary: "HR / Admin / Manager initiates separation on behalf of employee",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeID", "resignationDate", "reason"],
									properties: {
										employeeID:       { type: "string", description: "Mongo ObjectId of the employee being separated" },
										resignationDate:  { type: "string", format: "date" },
										lastWorkingDay:   { type: "string", format: "date", description: "Optional — auto-calc from notice period if omitted" },
										reason:           { type: "string", enum: ["Better Opportunity", "Personal Reasons", "Health Issues", "Relocation", "Higher Studies", "Family Reasons", "Performance Issues", "Termination", "Other"] },
										reasonDetails:    { type: "string" },
										noticePeriodWaived:{ type: "boolean" }
									}
								}
							}
						}
					},
					responses: { 201: { description: "Separation initiated" }, 400: { description: "Validation error" } }
				}
			},

			/* ================= TEAM MANAGEMENT ================= */
			"/api/v1/team/my-teams": {
				get: {
					tags: ["Team Management"],
					security: [{ bearerAuth: [] }],
					summary: "Get teams the logged-in employee owns (manager or team-lead)",
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/team": {
				get: {
					tags: ["Team Management"],
					security: [{ bearerAuth: [] }],
					summary: "List all teams (HR/Admin)",
					parameters: [
						{ name: "organizationID", in: "query", schema: { type: "string" } },
						{ name: "managerID",      in: "query", schema: { type: "string" } },
						{ name: "status",         in: "query", schema: { type: "string", enum: ["Active", "Archived"] } }
					],
					responses: { 200: { description: "OK" } }
				},
				post: {
					tags: ["Team Management"],
					security: [{ bearerAuth: [] }],
					summary: "Create a new team",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["name", "managerID", "organizationID"],
									properties: {
										name:           { type: "string" },
										description:    { type: "string" },
										managerID:      { type: "string", description: "Primary team manager (Mongo ObjectId)" },
										teamLeadID:     { type: "string", description: "Optional team lead (Mongo ObjectId)" },
										organizationID: { type: "string" },
										departmentID:   { type: "string" }
									}
								}
							}
						}
					},
					responses: { 201: { description: "Created" }, 400: { description: "Validation error" } }
				}
			},
			"/api/v1/team/move-members": {
				post: {
					tags: ["Team Management"],
					security: [{ bearerAuth: [] }],
					summary: "Move members between teams in bulk",
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["fromTeamID", "toTeamID", "employeeIDs"],
									properties: {
										fromTeamID:   { type: "string" },
										toTeamID:     { type: "string" },
										employeeIDs:  { type: "array", items: { type: "string" } }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Members moved" } }
				}
			},
			"/api/v1/team/import-excel": {
				post: {
					tags: ["Team Management"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk-create teams + members from an Excel upload",
					requestBody: {
						required: true,
						content: {
							"multipart/form-data": {
								schema: {
									type: "object",
									properties: {
										file: { type: "string", format: "binary", description: "Excel file with team + member rows" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Import complete" }, 400: { description: "Invalid file / validation errors" } }
				}
			},
			"/api/v1/team/{id}": {
				get: {
					tags: ["Team Management"],
					security: [{ bearerAuth: [] }],
					summary: "Get a single team by ID (with members populated)",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" }, 404: { description: "Not found" } }
				},
				put: {
					tags: ["Team Management"],
					security: [{ bearerAuth: [] }],
					summary: "Update team metadata (name, description, manager, lead, dept)",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										name:         { type: "string" },
										description:  { type: "string" },
										managerID:    { type: "string" },
										teamLeadID:   { type: "string" },
										departmentID: { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Updated" }, 404: { description: "Not found" } }
				},
				delete: {
					tags: ["Team Management"],
					security: [{ bearerAuth: [] }],
					summary: "Delete a team (Admin / HR-Admin only — hard delete)",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" }, 404: { description: "Not found" } }
				}
			},
			"/api/v1/team/{id}/archive": {
				patch: {
					tags: ["Team Management"],
					security: [{ bearerAuth: [] }],
					summary: "Archive a team (soft-disable)",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Archived" } }
				}
			},
			"/api/v1/team/{id}/transfer": {
				post: {
					tags: ["Team Management"],
					security: [{ bearerAuth: [] }],
					summary: "Transfer the entire team to a new manager (records to history)",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["newManagerID"],
									properties: {
										newManagerID: { type: "string" },
										reason:       { type: "string" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Transferred" } }
				}
			},
			"/api/v1/team/{id}/history": {
				get: {
					tags: ["Team Management"],
					security: [{ bearerAuth: [] }],
					summary: "Get the change/transfer history for a team",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "OK" } }
				}
			},
			"/api/v1/team/{id}/members": {
				post: {
					tags: ["Team Management"],
					security: [{ bearerAuth: [] }],
					summary: "Add a single member to a team",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeID"],
									properties: {
										employeeID: { type: "string" },
										role:       { type: "string", enum: ["Member", "Lead"], default: "Member" }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Member added" } }
				}
			},
			"/api/v1/team/{id}/members/bulk": {
				post: {
					tags: ["Team Management"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk-assign members to a team",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["employeeIDs"],
									properties: {
										employeeIDs: { type: "array", items: { type: "string" } }
									}
								}
							}
						}
					},
					responses: { 200: { description: "Members assigned" } }
				}
			},
			"/api/v1/team/{id}/members/{empId}": {
				delete: {
					tags: ["Team Management"],
					security: [{ bearerAuth: [] }],
					summary: "Remove a single member from a team",
					parameters: [
						{ name: "id",    in: "path", required: true, schema: { type: "string" } },
						{ name: "empId", in: "path", required: true, schema: { type: "string" } }
					],
					responses: { 200: { description: "Removed" } }
				}
			},

			// ═══════════════════════════════════════════════════════════════════════
			// LOOKUPS — dynamic enum store (domain-scoped key/value entries)
			// ═══════════════════════════════════════════════════════════════════════
			"/api/v1/lookup/list": {
				get: {
					tags: ["Lookups"],
					security: [{ bearerAuth: [] }],
					summary: "List lookups (optionally filter by domain / inactive)",
					parameters: [
						{ name: "domain",          in: "query", schema: { type: "string" }, description: "e.g. leave.adjustment.reason" },
						{ name: "includeInactive", in: "query", schema: { type: "boolean", default: false } }
					],
					responses: { 200: { description: "Lookup list" } }
				}
			},
			"/api/v1/lookup/domains": {
				get: {
					tags: ["Lookups"],
					security: [{ bearerAuth: [] }],
					summary: "List all distinct lookup domains in use",
					responses: { 200: { description: "Array of domain strings with counts" } }
				}
			},
			"/api/v1/lookup/employee-date-fields": {
				get: {
					tags: ["Lookups"],
					security: [{ bearerAuth: [] }],
					summary: "Schema introspection — Employee model's date fields (for eligibility-rule anchor picker)",
					responses: { 200: { description: "Array of date field names" } }
				}
			},
			"/api/v1/lookup/employee-field-schema": {
				get: {
					tags: ["Lookups"],
					security: [{ bearerAuth: [] }],
					summary: "Schema introspection — typed Employee field map (for rule-builder smart inputs)",
					responses: { 200: { description: "Field → type + enum values" } }
				}
			},
			"/api/v1/lookup/create": {
				post: {
					tags: ["Lookups"],
					security: [{ bearerAuth: [] }],
					summary: "Create a lookup entry",
					requestBody: {
						required: true,
						content: { "application/json": { schema: {
							type: "object",
							required: ["domain", "code", "label"],
							properties: {
								domain:         { type: "string", example: "leave.adjustment.reason" },
								code:           { type: "string", example: "opening-balance" },
								label:          { type: "string", example: "Opening Balance" },
								organizationID: { type: "string", description: "Optional org-scope; omit for system-wide" },
								isActive:       { type: "boolean", default: true },
								sortOrder:      { type: "number" }
							}
						} } }
					},
					responses: { 201: { description: "Created" }, 400: { description: "Validation error" } }
				}
			},
			"/api/v1/lookup/{lookupID}": {
				patch: {
					tags: ["Lookups"],
					security: [{ bearerAuth: [] }],
					summary: "Update a lookup",
					parameters: [{ name: "lookupID", in: "path", required: true, schema: { type: "string" } }],
					requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } },
					responses: { 200: { description: "Updated" }, 404: { description: "Not found" } }
				},
				delete: {
					tags: ["Lookups"],
					security: [{ bearerAuth: [] }],
					summary: "Delete a lookup (refuses if it's a system seed)",
					parameters: [{ name: "lookupID", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" }, 400: { description: "System seed cannot be deleted" } }
				}
			},

			// ═══════════════════════════════════════════════════════════════════════
			// LEAVE ADJUSTMENTS — audit-first event log + bulk import
			// ═══════════════════════════════════════════════════════════════════════
			"/api/v1/leave-adjustment/create": {
				post: {
					tags: ["Leave Adjustments"],
					security: [{ bearerAuth: [] }],
					summary: "Create a single leave adjustment (positive = grant, negative = deduct)",
					requestBody: {
						required: true,
						content: { "application/json": { schema: {
							type: "object",
							required: ["employeeID", "leaveTypeID", "days"],
							properties: {
								employeeID:       { type: "string" },
								leaveTypeID:     { type: "string" },
								days:             { type: "number", description: "Non-zero. +ve grants extra, -ve deducts." },
								effectiveMonth:  { type: "string", example: "2026-04-01", description: "First-of-month; lenient parser accepts many formats" },
								reasonCategoryID:{ type: "string", description: "Lookup _id in domain leave.adjustment.reason" },
								reasonNote:      { type: "string", description: "Required if no reasonCategoryID" }
							}
						} } }
					},
					responses: { 201: { description: "Adjustment recorded" }, 400: { description: "Validation error" }, 403: { description: "Cross-org access denied" } }
				}
			},
			"/api/v1/leave-adjustment/list": {
				get: {
					tags: ["Leave Adjustments"],
					security: [{ bearerAuth: [] }],
					summary: "List leave adjustments (filtered by employee / leaveType / month range / batch)",
					parameters: [
						{ name: "employeeID",     in: "query", schema: { type: "string" } },
						{ name: "leaveTypeID",    in: "query", schema: { type: "string" } },
						{ name: "organizationID", in: "query", schema: { type: "string" } },
						{ name: "fromMonth",      in: "query", schema: { type: "string", example: "2026-04" } },
						{ name: "toMonth",        in: "query", schema: { type: "string", example: "2026-05" } },
						{ name: "importBatchID",  in: "query", schema: { type: "string" } },
						{ name: "page",           in: "query", schema: { type: "integer", default: 1 } },
						{ name: "limit",          in: "query", schema: { type: "integer", default: 100, maximum: 500 } }
					],
					responses: { 200: { description: "Paginated adjustments" } }
				}
			},
			"/api/v1/leave-adjustment/update/{id}": {
				patch: {
					tags: ["Leave Adjustments"],
					security: [{ bearerAuth: [] }],
					summary: "Edit a single adjustment (refuses if it's a reversal or already reversed)",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					requestBody: { required: true, content: { "application/json": { schema: {
						type: "object",
						properties: {
							days:             { type: "number" },
							effectiveMonth:   { type: "string" },
							reasonCategoryID: { type: "string" },
							reasonNote:       { type: "string" }
						}
					} } } },
					responses: { 200: { description: "Updated" }, 400: { description: "Immutable / validation" } }
				}
			},
			"/api/v1/leave-adjustment/bulk-update": {
				patch: {
					tags: ["Leave Adjustments"],
					security: [{ bearerAuth: [] }],
					summary: "Apply same patch to many adjustments (all-or-nothing)",
					requestBody: { required: true, content: { "application/json": { schema: {
						type: "object",
						required: ["ids", "patch"],
						properties: {
							ids:   { type: "array", items: { type: "string" }, maxItems: 1000 },
							patch: { type: "object", description: "Any subset of: days, effectiveMonth, reasonCategoryID, reasonNote" }
						}
					} } } },
					responses: { 200: { description: "Bulk updated" }, 400: { description: "Some rows immutable" } }
				}
			},
			"/api/v1/leave-adjustment/reverse/{id}": {
				patch: {
					tags: ["Leave Adjustments"],
					security: [{ bearerAuth: [] }],
					summary: "Create a counter-adjustment with opposite sign (audit-preserving undo)",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					requestBody: { content: { "application/json": { schema: {
						type: "object",
						properties: { reasonNote: { type: "string", description: "Why being reversed" } }
					} } } },
					responses: { 200: { description: "Reversal created" }, 400: { description: "Already reversed or itself a reversal" } }
				}
			},
			"/api/v1/leave-adjustment/bulk-import": {
				post: {
					tags: ["Leave Adjustments"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk-import adjustments from parsed Excel rows (mobile-based match, ALL-OR-NOTHING)",
					requestBody: { required: true, content: { "application/json": { schema: {
						type: "object",
						required: ["rows", "organizationID"],
						properties: {
							organizationID:  { type: "string" },
							rows:            { type: "array", maxItems: 5000, items: { type: "object", properties: {
								employeeMobile:  { type: "string", description: "Lenient: +91 / 91 / leading-0 / spaces / dashes auto-stripped" },
								leaveTypeName:   { type: "string" },
								days:            { type: "number" },
								effectiveMonth:  { type: "string" },
								reasonCode:      { type: "string" },
								reasonNote:      { type: "string" }
							} } },
							importBatchID:   { type: "string", description: "Optional client-provided batch id" }
						}
					} } } },
					responses: { 201: { description: "All rows imported" }, 400: { description: "Validation errors — nothing imported" } }
				}
			},
			"/api/v1/leave-adjustment/bulk-import/{importBatchID}": {
				delete: {
					tags: ["Leave Adjustments"],
					security: [{ bearerAuth: [] }],
					summary: "Reverse entire import batch (creates compensating reversal rows; never hard-delete)",
					parameters: [{ name: "importBatchID", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Rolled back" }, 404: { description: "Batch not found / already rolled back" } }
				}
			},

			// ═══════════════════════════════════════════════════════════════════════
			// LEAVE HISTORICAL USAGE — back-dated approved Leave rows
			// ═══════════════════════════════════════════════════════════════════════
			"/api/v1/leave-adjustment/bulk-mark-used": {
				post: {
					tags: ["Leave Historical Usage"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk-import historical leave usage (creates back-dated APPROVED Leave docs)",
					description: "Creates Leave rows with status=Approved and a shared importBatchID. Each row links into Employee.leaverequest so Total Taken updates. ALL-OR-NOTHING.",
					requestBody: { required: true, content: { "application/json": { schema: {
						type: "object",
						required: ["rows", "organizationID"],
						properties: {
							organizationID:  { type: "string" },
							rows:            { type: "array", maxItems: 5000, items: { type: "object", properties: {
								employeeMobile:  { type: "string" },
								leaveTypeName:   { type: "string" },
								usageDays:       { type: "number", description: ">0; 0.5 = half day" },
								usedInMonth:     { type: "string", example: "2026-04" },
								reason:          { type: "string" }
							} } },
							importBatchID:   { type: "string" }
						}
					} } } },
					responses: { 201: { description: "All rows created" }, 400: { description: "Validation errors — nothing imported" } }
				}
			},
			"/api/v1/leave-adjustment/bulk-mark-used/{importBatchID}": {
				delete: {
					tags: ["Leave Historical Usage"],
					security: [{ bearerAuth: [] }],
					summary: "Hard-delete entire historical-usage batch (unlinks from Employee.leaverequest too)",
					parameters: [{ name: "importBatchID", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" }, 404: { description: "Batch not found" } }
				}
			},
			"/api/v1/leave-adjustment/historical-usage/list": {
				get: {
					tags: ["Leave Historical Usage"],
					security: [{ bearerAuth: [] }],
					summary: "List back-dated Leave rows (importBatchID-tagged only; real requests excluded)",
					parameters: [
						{ name: "employeeID",     in: "query", schema: { type: "string" } },
						{ name: "leaveTypeID",    in: "query", schema: { type: "string" } },
						{ name: "organizationID", in: "query", schema: { type: "string" } },
						{ name: "fromMonth",      in: "query", schema: { type: "string" } },
						{ name: "toMonth",        in: "query", schema: { type: "string" } },
						{ name: "importBatchID",  in: "query", schema: { type: "string" } },
						{ name: "page",           in: "query", schema: { type: "integer", default: 1 } },
						{ name: "limit",          in: "query", schema: { type: "integer", default: 100 } }
					],
					responses: { 200: { description: "Paginated; also self-heals missing Employee.leaverequest links" } }
				}
			},
			"/api/v1/leave-adjustment/historical-usage/update/{id}": {
				patch: {
					tags: ["Leave Historical Usage"],
					security: [{ bearerAuth: [] }],
					summary: "Edit a single historical-usage row (re-derives startdate/enddate from days+month)",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					requestBody: { required: true, content: { "application/json": { schema: {
						type: "object",
						properties: {
							usageDays:   { type: "number" },
							usedInMonth: { type: "string" },
							reason:      { type: "string" }
						}
					} } } },
					responses: { 200: { description: "Updated; auto-relinks if orphan" }, 400: { description: "Not a batch row" } }
				}
			},
			"/api/v1/leave-adjustment/historical-usage/bulk-update": {
				patch: {
					tags: ["Leave Historical Usage"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk edit historical-usage rows (all-or-nothing)",
					requestBody: { required: true, content: { "application/json": { schema: {
						type: "object",
						required: ["ids", "patch"],
						properties: {
							ids:   { type: "array", items: { type: "string" }, maxItems: 1000 },
							patch: { type: "object", description: "Any subset of: usageDays, usedInMonth, reason" }
						}
					} } } },
					responses: { 200: { description: "Bulk updated" } }
				}
			},
			"/api/v1/leave-adjustment/historical-usage/delete/{id}": {
				delete: {
					tags: ["Leave Historical Usage"],
					security: [{ bearerAuth: [] }],
					summary: "Hard-delete a single historical-usage row (unlinks from Employee.leaverequest first)",
					parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" } }
				}
			},
			"/api/v1/leave-adjustment/historical-usage/bulk-delete": {
				post: {
					tags: ["Leave Historical Usage"],
					security: [{ bearerAuth: [] }],
					summary: "Bulk hard-delete historical-usage rows",
					requestBody: { required: true, content: { "application/json": { schema: {
						type: "object",
						required: ["ids"],
						properties: { ids: { type: "array", items: { type: "string" }, maxItems: 1000 } }
					} } } },
					responses: { 200: { description: "Bulk deleted" } }
				}
			},
			"/api/v1/leave-adjustment/historical-usage/repair-links": {
				post: {
					tags: ["Leave Historical Usage"],
					security: [{ bearerAuth: [] }],
					summary: "Idempotent repair — $addToSet missing Leave _id into Employee.leaverequest",
					description: "Run once after migrating legacy imports created before the link-fix landed. Safe to re-run.",
					responses: { 200: { description: "{ scanned, relinked }" } }
				}
			},
			"/api/v1/leave-adjustment/historical-usage/repair-leave-types": {
				post: {
					tags: ["Leave Historical Usage"],
					security: [{ bearerAuth: [] }],
					summary: "Idempotent repair — remap rows pointing to ancestor-org LeaveType → exact-org same-named",
					description: "Fixes legacy batch imports that resolved leaveType to the wrong org level (parent vs child). Safe to re-run.",
					parameters: [{ name: "organizationID", in: "query", schema: { type: "string" }, description: "Admin-only scope override" }],
					responses: { 200: { description: "{ adjustmentsScanned, leavesScanned, adjustmentsFixed, leavesFixed }" } }
				}
			},

			// ═══════════════════════════════════════════════════════════════════════
			// LEAVE PLANS — bundle types into reusable plans + assignment rules
			// ═══════════════════════════════════════════════════════════════════════
			"/api/v1/leave-plan/create": {
				post: {
					tags: ["Leave Plans"],
					security: [{ bearerAuth: [] }],
					summary: "Create a leave plan (bundle of leave types with optional per-cohort overrides)",
					requestBody: { required: true, content: { "application/json": { schema: {
						type: "object",
						required: ["name", "organizationID", "leaveTypes"],
						properties: {
							name:           { type: "string" },
							description:    { type: "string" },
							organizationID: { type: "string" },
							isActive:       { type: "boolean", default: true },
							leaveTypes:     { type: "array", items: { type: "object", properties: {
								leaveTypeID:        { type: "string" },
								maxDaysOverride:   { type: "number", description: "Override the leaveType's maxDays for this plan" },
								eligibilityOverride: { type: "object" }
							} } }
						}
					} } } },
					responses: { 201: { description: "Created" } }
				}
			},
			"/api/v1/leave-plan/list": {
				get: {
					tags: ["Leave Plans"],
					security: [{ bearerAuth: [] }],
					summary: "List leave plans in org scope",
					parameters: [{ name: "organizationID", in: "query", schema: { type: "string" } }],
					responses: { 200: { description: "Plans" } }
				}
			},
			"/api/v1/leave-plan/{planID}": {
				get: {
					tags: ["Leave Plans"],
					security: [{ bearerAuth: [] }],
					summary: "Get one plan with populated leaveTypes",
					parameters: [{ name: "planID", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Plan" }, 404: { description: "Not found" } }
				},
				patch: {
					tags: ["Leave Plans"],
					security: [{ bearerAuth: [] }],
					summary: "Update plan metadata + leaveType overrides",
					parameters: [{ name: "planID", in: "path", required: true, schema: { type: "string" } }],
					requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } },
					responses: { 200: { description: "Updated" } }
				},
				delete: {
					tags: ["Leave Plans"],
					security: [{ bearerAuth: [] }],
					summary: "Delete a plan (refuses if employees / rules still reference it)",
					parameters: [{ name: "planID", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" }, 400: { description: "In use" } }
				}
			},
			"/api/v1/leave-plan/rule/create": {
				post: {
					tags: ["Leave Plans"],
					security: [{ bearerAuth: [] }],
					summary: "Create an assignment rule (declarative conditions → plan)",
					requestBody: { required: true, content: { "application/json": { schema: {
						type: "object",
						required: ["leavePlanID", "name", "conditions"],
						properties: {
							leavePlanID:   { type: "string" },
							name:          { type: "string" },
							priority:      { type: "number", default: 100 },
							isActive:      { type: "boolean", default: true },
							conditions:    { type: "array", items: { type: "object", properties: {
								field:     { type: "string", example: "designation" },
								operator:  { type: "string", example: "equals" },
								value:     { description: "Mixed type — string / array / number" }
							} } }
						}
					} } } },
					responses: { 201: { description: "Rule created" } }
				}
			},
			"/api/v1/leave-plan/rule/list": {
				get: {
					tags: ["Leave Plans"],
					security: [{ bearerAuth: [] }],
					summary: "List rules (optionally filter by planID)",
					parameters: [{ name: "planID", in: "query", schema: { type: "string" } }],
					responses: { 200: { description: "Rules" } }
				}
			},
			"/api/v1/leave-plan/rule/{ruleID}": {
				patch: {
					tags: ["Leave Plans"],
					security: [{ bearerAuth: [] }],
					summary: "Update a rule",
					parameters: [{ name: "ruleID", in: "path", required: true, schema: { type: "string" } }],
					requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } },
					responses: { 200: { description: "Updated" } }
				},
				delete: {
					tags: ["Leave Plans"],
					security: [{ bearerAuth: [] }],
					summary: "Delete a rule",
					parameters: [{ name: "ruleID", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "Deleted" } }
				}
			},
			"/api/v1/leave-plan/preview-assignments": {
				get: {
					tags: ["Leave Plans"],
					security: [{ bearerAuth: [] }],
					summary: "Dry-run — show which employees each rule would match without writing",
					parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }],
					responses: { 200: { description: "{ planID → [employees] } preview" } }
				}
			},
			"/api/v1/leave-plan/apply-assignments": {
				post: {
					tags: ["Leave Plans"],
					security: [{ bearerAuth: [] }],
					summary: "Commit — actually set Employee.leavePlanID based on rule matches",
					requestBody: { content: { "application/json": { schema: {
						type: "object",
						properties: {
							organizationID:    { type: "string" },
							overwriteExisting: { type: "boolean", default: false }
						}
					} } } },
					responses: { 200: { description: "{ assigned, skipped }" } }
				}
			},
			"/api/v1/leave-plan/resolve/{employeeID}": {
				get: {
					tags: ["Leave Plans"],
					security: [{ bearerAuth: [] }],
					summary: "Resolve which plan applies to an employee (rules → designation.leavePlanID → department.leavePlanID → org default)",
					parameters: [{ name: "employeeID", in: "path", required: true, schema: { type: "string" } }],
					responses: { 200: { description: "{ planID, source, plan }" } }
				}
			},
			"/api/v1/leave-plan/assign/{employeeID}": {
				patch: {
					tags: ["Leave Plans"],
					security: [{ bearerAuth: [] }],
					summary: "Manually assign a plan to one employee (overrides resolver)",
					parameters: [{ name: "employeeID", in: "path", required: true, schema: { type: "string" } }],
					requestBody: { required: true, content: { "application/json": { schema: {
						type: "object",
						required: ["leavePlanID"],
						properties: { leavePlanID: { type: "string", description: "null = unassign" } }
					} } } },
					responses: { 200: { description: "Assigned" } }
				}
			}
		}
	},
	apis: ["./routes/*.js"],
};

// ─── Income Tax Reports (HR/Admin + employee self-service) ──────────────────────────────────
// Kept as a plain merge rather than inline swagger-jsdoc paths above purely for edit-locality —
// same schema shape, same options object underneath.
Object.assign(options.definition.paths, {
	"/api/v1/income-tax-report/bulk-summary": {
		get: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "TDS bulk summary for multiple employees or a whole org",
			parameters: [
				{ in: "query", name: "employeeIds", schema: { type: "string" }, description: "Comma-separated employee IDs (use this OR organizationID+allInOrg)" },
				{ in: "query", name: "organizationID", schema: { type: "string" } },
				{ in: "query", name: "allInOrg", schema: { type: "string", enum: ["1", "true"] }, description: "If set, returns every Active employee in organizationID" },
				{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } },
			],
			responses: { 200: { description: "Bulk TDS summary" } }
		}
	},
	"/api/v1/income-tax-report/form-24q-export": {
		get: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "Export Form 24Q (quarterly TDS return) for an organization",
			parameters: [
				{ in: "query", name: "quarter", required: true, schema: { type: "string", enum: ["Q1", "Q2", "Q3", "Q4"] } },
				{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } },
				{ in: "query", name: "organizationID", schema: { type: "string" }, description: "Defaults to the caller's own org" },
			],
			responses: { 200: { description: "Form 24Q export data" } }
		}
	},
	"/api/v1/income-tax-report/form-24q-annexure-ii": {
		get: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "Form 24Q Annexure II — annual salary detail for every active employee in an org",
			parameters: [
				{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } },
				{ in: "query", name: "organizationID", schema: { type: "string" } },
			],
			responses: { 200: { description: "Annexure II rows" } }
		}
	},
	"/api/v1/income-tax-report/tds-register": {
		get: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "TDS register — month-wise deducted tax for every active employee in an org",
			parameters: [
				{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } },
				{ in: "query", name: "organizationID", schema: { type: "string" } },
			],
			responses: { 200: { description: "TDS register rows" } }
		}
	},
	"/api/v1/income-tax-report/pan-compliance": {
		get: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "PAN compliance check — employees missing/invalid PAN (206AA exposure)",
			parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }],
			responses: { 200: { description: "PAN compliance report" } }
		}
	},
	"/api/v1/income-tax-report/profile/{employeeId}": {
		get: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "Employee tax profile (PAN, regime preference, org/dept/designation)",
			parameters: [
				{ in: "path", name: "employeeId", required: true, schema: { type: "string" } },
				{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } },
			],
			responses: { 200: { description: "Tax profile" }, 404: { description: "Employee not found" } }
		}
	},
	"/api/v1/income-tax-report/tds-summary/{employeeId}": {
		get: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "Month-wise TDS summary for one employee",
			parameters: [
				{ in: "path", name: "employeeId", required: true, schema: { type: "string" } },
				{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } },
			],
			responses: { 200: { description: "TDS summary" } }
		}
	},
	"/api/v1/income-tax-report/annual-computation/{employeeId}": {
		get: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "Full annual tax computation (gross, exemptions, deductions, tax payable) for one employee",
			parameters: [
				{ in: "path", name: "employeeId", required: true, schema: { type: "string" } },
				{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } },
			],
			responses: { 200: { description: "Annual tax computation" } }
		}
	},
	"/api/v1/income-tax-report/form-24q/{employeeId}": {
		get: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "Form 24Q quarterly TDS detail for one employee",
			parameters: [
				{ in: "path", name: "employeeId", required: true, schema: { type: "string" } },
				{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } },
				{ in: "query", name: "quarter", schema: { type: "string", enum: ["Q1", "Q2", "Q3", "Q4"] }, description: "Omit to return all 4 quarters" },
			],
			responses: { 200: { description: "Form 24Q detail" } }
		}
	},
	"/api/v1/income-tax-report/investment-declaration/{employeeId}": {
		get: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "Employee's tax-saving investment declaration for a financial year",
			parameters: [
				{ in: "path", name: "employeeId", required: true, schema: { type: "string" } },
				{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } },
			],
			responses: { 200: { description: "Investment declaration" } }
		}
	},
	"/api/v1/income-tax-report/regime-comparison/{employeeId}": {
		get: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "Old vs New tax regime side-by-side comparison for one employee",
			parameters: [
				{ in: "path", name: "employeeId", required: true, schema: { type: "string" } },
				{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } },
			],
			responses: { 200: { description: "Regime comparison" } }
		}
	},
	"/api/v1/income-tax-report/hra-exemption/{employeeId}": {
		get: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "HRA exemption calculation (Sec 10(13A)) for one employee",
			parameters: [
				{ in: "path", name: "employeeId", required: true, schema: { type: "string" } },
				{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } },
				{ in: "query", name: "rentPaid", schema: { type: "number" }, description: "Monthly rent paid" },
				{ in: "query", name: "metro", schema: { type: "string", enum: ["true", "false"] }, description: "Whether the employee resides in a metro city (50% vs 40% of basic)" },
			],
			responses: { 200: { description: "HRA exemption breakdown" } }
		}
	},
	"/api/v1/income-tax-report/year-on-year/{employeeId}": {
		get: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "Year-on-year tax/salary trend for one employee",
			parameters: [
				{ in: "path", name: "employeeId", required: true, schema: { type: "string" } },
				{ in: "query", name: "years", schema: { type: "integer", minimum: 1, maximum: 7, default: 3 } },
			],
			responses: { 200: { description: "Year-on-year trend" } }
		}
	},
	"/api/v1/income-tax-report/form-12ba/{employeeId}": {
		get: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "Form 12BA — statement of perquisites and fringe benefits for one employee",
			parameters: [
				{ in: "path", name: "employeeId", required: true, schema: { type: "string" } },
				{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } },
			],
			responses: { 200: { description: "Form 12BA" } }
		}
	},
	"/api/v1/income-tax-report/me/profile": {
		get: { tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }], summary: "My tax profile (employee self-service)", parameters: [{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } }], responses: { 200: { description: "Tax profile" } } }
	},
	"/api/v1/income-tax-report/me/tds-summary": {
		get: { tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }], summary: "My month-wise TDS summary (employee self-service)", parameters: [{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } }], responses: { 200: { description: "TDS summary" } } }
	},
	"/api/v1/income-tax-report/me/annual-computation": {
		get: { tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }], summary: "My full annual tax computation (employee self-service)", parameters: [{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } }], responses: { 200: { description: "Annual tax computation" } } }
	},
	"/api/v1/income-tax-report/me/regime-comparison": {
		get: { tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }], summary: "My Old vs New regime comparison (employee self-service)", parameters: [{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } }], responses: { 200: { description: "Regime comparison" } } }
	},
	"/api/v1/income-tax-report/me/hra-exemption": {
		get: { tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }], summary: "My HRA exemption calculation (employee self-service)", parameters: [
			{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } },
			{ in: "query", name: "rentPaid", schema: { type: "number" } },
			{ in: "query", name: "metro", schema: { type: "string", enum: ["true", "false"] } },
		], responses: { 200: { description: "HRA exemption breakdown" } } }
	},
	"/api/v1/income-tax-report/me/form-12ba": {
		get: { tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }], summary: "My Form 12BA — perquisites statement (employee self-service)", parameters: [{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } }], responses: { 200: { description: "Form 12BA" } } }
	},
	"/api/v1/income-tax-report/form16/my/{fy}": {
		get: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "My Form 16 for a financial year (employee self-service). Renders Part B live until HR finalizes it, then serves the frozen snapshot.",
			parameters: [{ in: "path", name: "fy", required: true, schema: { type: "string", example: "2025-2026" } }],
			responses: { 200: { description: "Form 16" }, 404: { description: "Not yet generated for this FY" } }
		}
	},
	"/api/v1/income-tax-report/form16": {
		get: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "List Form 16 records for an organization + FY (HR/Admin)",
			parameters: [
				{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } },
				{ in: "query", name: "organizationID", schema: { type: "string" } },
			],
			responses: { 200: { description: "Form 16 records" } }
		}
	},
	"/api/v1/income-tax-report/form16/{employeeId}": {
		get: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "Generate/refresh Form 16 Part B for one employee",
			parameters: [
				{ in: "path", name: "employeeId", required: true, schema: { type: "string" } },
				{ in: "query", name: "fy", schema: { type: "string", example: "2025-2026" } },
				{ in: "query", name: "force", schema: { type: "string", enum: ["true", "false"] }, description: "Force regeneration even if already finalized" },
			],
			responses: { 200: { description: "Form 16 Part B" } }
		}
	},
	"/api/v1/income-tax-report/form16/bulk-generate": {
		post: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "Bulk-generate Form 16 Part B for every active employee in an organization",
			requestBody: { content: { "application/json": { schema: { type: "object", properties: { financialYear: { type: "string", example: "2025-2026" }, organizationID: { type: "string" }, force: { type: "boolean" } } } } } },
			responses: { 200: { description: "Bulk generation result" } }
		}
	},
	"/api/v1/income-tax-report/form16/finalize-bulk": {
		post: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "Bulk-finalize (issue, freeze) Form 16 for every ready record in an organization + FY",
			requestBody: { content: { "application/json": { schema: { type: "object", properties: { financialYear: { type: "string", example: "2025-2026" }, organizationID: { type: "string" } } } } } },
			responses: { 200: { description: "Bulk finalize result" } }
		}
	},
	"/api/v1/income-tax-report/form16/bulk-upload-part-a": {
		post: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "Bulk-upload TRACES Form 16 Part A PDFs via a single ZIP (matched to employees by filename)",
			requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object", required: ["file"], properties: { file: { type: "string", format: "binary", description: "ZIP of Part A PDFs" }, financialYear: { type: "string", example: "2025-2026" }, organizationID: { type: "string" } } } } } },
			responses: { 200: { description: "Upload result" }, 400: { description: "No PDF files found in the ZIP" } }
		}
	},
	"/api/v1/income-tax-report/form16/upload-part-a/{employeeId}": {
		post: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "Upload one employee's TRACES Form 16 Part A PDF",
			parameters: [{ in: "path", name: "employeeId", required: true, schema: { type: "string" } }],
			requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object", required: ["file"], properties: { file: { type: "string", format: "binary" }, fy: { type: "string", example: "2025-2026" } } } } } },
			responses: { 200: { description: "Uploaded" }, 400: { description: "PDF file is required" } }
		}
	},
	"/api/v1/income-tax-report/form16/finalize/{employeeId}": {
		post: {
			tags: ["Income Tax Reports"], security: [{ bearerAuth: [] }],
			summary: "Finalize (issue, freeze) one employee's Form 16 — requires both Part A and Part B to be ready",
			parameters: [{ in: "path", name: "employeeId", required: true, schema: { type: "string" } }],
			requestBody: { content: { "application/json": { schema: { type: "object", properties: { financialYear: { type: "string", example: "2025-2026" } } } } } },
			responses: { 200: { description: "Finalized" }, 400: { description: "Record not ready (status must be complete)" }, 404: { description: "Form 16 record not found for this FY" } }
		}
	},
});

// ─── Recruitment / ATS + WhatsApp + Tax Config + TDS Challan ─────────────────────────────────
Object.assign(options.definition.paths, {
	"/api/v1/job": {
		get: { tags: ["Recruitment - Jobs"], security: [{ bearerAuth: [] }], summary: "List job requisitions", parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }, { in: "query", name: "status", schema: { type: "string" } }], responses: { 200: { description: "Job list" } } },
		post: { tags: ["Recruitment - Jobs"], security: [{ bearerAuth: [] }], summary: "Create a job requisition", requestBody: { content: { "application/json": { schema: { type: "object" } } } }, responses: { 201: { description: "Created" } } }
	},
	"/api/v1/job/dashboard/summary": {
		get: { tags: ["Recruitment - Jobs"], security: [{ bearerAuth: [] }], summary: "Recruitment dashboard summary (open positions, applications, pipeline counts)", parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }], responses: { 200: { description: "Summary" } } }
	},
	"/api/v1/job/import": {
		post: { tags: ["Recruitment - Jobs"], security: [{ bearerAuth: [] }], summary: "Bulk-import job requisitions from Excel", requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object", required: ["file"], properties: { file: { type: "string", format: "binary" } } } } } }, responses: { 200: { description: "Import result" } } }
	},
	"/api/v1/job/bulk": {
		delete: { tags: ["Recruitment - Jobs"], security: [{ bearerAuth: [] }], summary: "Bulk-delete job requisitions", requestBody: { content: { "application/json": { schema: { type: "object", properties: { jobIDs: { type: "array", items: { type: "string" } } } } } } }, responses: { 200: { description: "Deleted" } } }
	},
	"/api/v1/job/bulk/status": {
		patch: { tags: ["Recruitment - Jobs"], security: [{ bearerAuth: [] }], summary: "Bulk-update status for multiple job requisitions", requestBody: { content: { "application/json": { schema: { type: "object", properties: { jobIDs: { type: "array", items: { type: "string" } }, status: { type: "string" } } } } } }, responses: { 200: { description: "Updated" } } }
	},
	"/api/v1/job/{id}": {
		get: { tags: ["Recruitment - Jobs"], security: [{ bearerAuth: [] }], summary: "Get one job requisition", parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], responses: { 200: { description: "Job" }, 404: { description: "Not found" } } },
		put: { tags: ["Recruitment - Jobs"], security: [{ bearerAuth: [] }], summary: "Update a job requisition", parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: { type: "object" } } } }, responses: { 200: { description: "Updated" } } },
		delete: { tags: ["Recruitment - Jobs"], security: [{ bearerAuth: [] }], summary: "Delete a job requisition", parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], responses: { 200: { description: "Deleted" } } }
	},
	"/api/v1/job/{id}/submit": {
		patch: { tags: ["Recruitment - Jobs"], security: [{ bearerAuth: [] }], summary: "Submit a draft job requisition for approval", parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], responses: { 200: { description: "Submitted" } } }
	},
	"/api/v1/job/{id}/approve": {
		patch: { tags: ["Recruitment - Jobs"], security: [{ bearerAuth: [] }], summary: "Approve a job requisition (publishes it)", parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], responses: { 200: { description: "Approved" } } }
	},
	"/api/v1/job/{id}/reject": {
		patch: { tags: ["Recruitment - Jobs"], security: [{ bearerAuth: [] }], summary: "Reject a job requisition", parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: { type: "object", properties: { reason: { type: "string" } } } } } }, responses: { 200: { description: "Rejected" } } }
	},
	"/api/v1/job/{id}/status": {
		patch: { tags: ["Recruitment - Jobs"], security: [{ bearerAuth: [] }], summary: "Update a job requisition's status (e.g. Open → On Hold → Closed)", parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: { type: "object", properties: { status: { type: "string" } } } } } }, responses: { 200: { description: "Updated" } } }
	},

	"/api/v1/job-application": {
		get: { tags: ["Recruitment - Applications"], security: [{ bearerAuth: [] }], summary: "List candidate applications", parameters: [{ in: "query", name: "jobId", schema: { type: "string" } }, { in: "query", name: "stage", schema: { type: "string" } }], responses: { 200: { description: "Application list" } } },
		post: { tags: ["Recruitment - Applications"], security: [{ bearerAuth: [] }], summary: "Create a candidate application (internal/HR-entered)", requestBody: { content: { "application/json": { schema: { type: "object" } } } }, responses: { 201: { description: "Created" } } }
	},
	"/api/v1/job-application/job/{jobId}": {
		get: { tags: ["Recruitment - Applications"], security: [{ bearerAuth: [] }], summary: "List applications for a specific job", parameters: [{ in: "path", name: "jobId", required: true, schema: { type: "string" } }], responses: { 200: { description: "Applications for this job" } } }
	},
	"/api/v1/job-application/bulk/status": {
		patch: { tags: ["Recruitment - Applications"], security: [{ bearerAuth: [] }], summary: "Bulk-move applications to a new pipeline stage", requestBody: { content: { "application/json": { schema: { type: "object", properties: { applicationIDs: { type: "array", items: { type: "string" } }, stage: { type: "string" } } } } } }, responses: { 200: { description: "Updated" } } }
	},
	"/api/v1/job-application/{id}": {
		get: { tags: ["Recruitment - Applications"], security: [{ bearerAuth: [] }], summary: "Get one candidate application", parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], responses: { 200: { description: "Application" } } }
	},
	"/api/v1/job-application/{id}/status": {
		patch: { tags: ["Recruitment - Applications"], security: [{ bearerAuth: [] }], summary: "Move one application to a new pipeline stage", parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: { type: "object", properties: { stage: { type: "string" } } } } } }, responses: { 200: { description: "Updated" } } }
	},
	"/api/v1/job-application/{id}/notes": {
		post: { tags: ["Recruitment - Applications"], security: [{ bearerAuth: [] }], summary: "Add an internal note to a candidate application", parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: { type: "object", properties: { note: { type: "string" } } } } } }, responses: { 200: { description: "Added" } } }
	},
	"/api/v1/job-application/{id}/offer": {
		post: { tags: ["Recruitment - Applications"], security: [{ bearerAuth: [] }], summary: "Extend an offer to a candidate", parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: { type: "object" } } } }, responses: { 200: { description: "Offer extended" } } }
	},

	"/api/v1/interview": {
		get: { tags: ["Recruitment - Interviews"], security: [{ bearerAuth: [] }], summary: "List scheduled interviews", parameters: [{ in: "query", name: "applicationId", schema: { type: "string" } }], responses: { 200: { description: "Interview list" } } },
		post: { tags: ["Recruitment - Interviews"], security: [{ bearerAuth: [] }], summary: "Schedule an interview", requestBody: { content: { "application/json": { schema: { type: "object" } } } }, responses: { 201: { description: "Scheduled" } } }
	},
	"/api/v1/interview/application/{applicationId}": {
		get: { tags: ["Recruitment - Interviews"], security: [{ bearerAuth: [] }], summary: "List interviews for a specific application", parameters: [{ in: "path", name: "applicationId", required: true, schema: { type: "string" } }], responses: { 200: { description: "Interviews for this application" } } }
	},
	"/api/v1/interview/{id}": {
		patch: { tags: ["Recruitment - Interviews"], security: [{ bearerAuth: [] }], summary: "Reschedule/update an interview", parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: { type: "object" } } } }, responses: { 200: { description: "Updated" } } }
	},
	"/api/v1/interview/{id}/feedback": {
		post: { tags: ["Recruitment - Interviews"], security: [{ bearerAuth: [] }], summary: "Submit interviewer feedback/scorecard", parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: { type: "object" } } } }, responses: { 200: { description: "Feedback recorded" } } }
	},

	"/api/v1/careers/{orgId}/jobs": {
		get: { tags: ["Careers Portal (Public)"], summary: "Public: list open jobs for an org's career site", parameters: [{ in: "path", name: "orgId", required: true, schema: { type: "string" } }], responses: { 200: { description: "Open jobs" } } }
	},
	"/api/v1/careers/{orgId}/jobs/{jobId}": {
		get: { tags: ["Careers Portal (Public)"], summary: "Public: get one open job's detail", parameters: [{ in: "path", name: "orgId", required: true, schema: { type: "string" } }, { in: "path", name: "jobId", required: true, schema: { type: "string" } }], responses: { 200: { description: "Job detail" }, 404: { description: "Not found / not open" } } }
	},
	"/api/v1/careers/{orgId}/company": {
		get: { tags: ["Careers Portal (Public)"], summary: "Public: career-site company branding (name, logo, description)", parameters: [{ in: "path", name: "orgId", required: true, schema: { type: "string" } }], responses: { 200: { description: "Company info" } } }
	},
	"/api/v1/careers/{orgId}/apply": {
		post: { tags: ["Careers Portal (Public)"], summary: "Public: submit a candidate application (resume upload)", parameters: [{ in: "path", name: "orgId", required: true, schema: { type: "string" } }], requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object" } } } }, responses: { 201: { description: "Application submitted" } } }
	},
	"/api/v1/careers/{orgId}/otp/request": {
		post: { tags: ["Careers Portal (Public)"], summary: "Public: request an OTP to verify email/mobile before applying or tracking", parameters: [{ in: "path", name: "orgId", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: { type: "object" } } } }, responses: { 200: { description: "OTP sent" } } }
	},
	"/api/v1/careers/{orgId}/otp/verify": {
		post: { tags: ["Careers Portal (Public)"], summary: "Public: verify the OTP sent for career-portal access", parameters: [{ in: "path", name: "orgId", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: { type: "object" } } } }, responses: { 200: { description: "Verified" }, 400: { description: "Invalid/expired OTP" } } }
	},
	"/api/v1/careers/{orgId}/track": {
		get: { tags: ["Careers Portal (Public)"], summary: "Public: track my application status (OTP-gated)", parameters: [{ in: "path", name: "orgId", required: true, schema: { type: "string" } }], responses: { 200: { description: "Application status" } } }
	},
	"/api/v1/careers/{orgId}/offer/{applicationId}": {
		get: { tags: ["Careers Portal (Public)"], summary: "Public: view an extended offer (OTP-gated)", parameters: [{ in: "path", name: "orgId", required: true, schema: { type: "string" } }, { in: "path", name: "applicationId", required: true, schema: { type: "string" } }], responses: { 200: { description: "Offer detail" } } }
	},
	"/api/v1/careers/{orgId}/offer/{applicationId}/respond": {
		post: { tags: ["Careers Portal (Public)"], summary: "Public: accept or decline an extended offer", parameters: [{ in: "path", name: "orgId", required: true, schema: { type: "string" } }, { in: "path", name: "applicationId", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: { type: "object", properties: { response: { type: "string", enum: ["accepted", "declined"] } } } } } }, responses: { 200: { description: "Recorded" } } }
	},

	"/api/v1/tax-config": {
		get: { tags: ["Tax Config"], security: [{ bearerAuth: [] }], summary: "List configured financial years' tax config (read: Admin or TAX_CONFIG_VIEW)", description: "Income-tax slabs/surcharge/cess/§206AA are GLOBAL — one config per FY for the whole tenant, because these rates are legally uniform across all Indian companies in a group. Readable by Admin or any Owner/HR granted the TAX_CONFIG_VIEW permission.", responses: { 200: { description: "Tax config list" }, 403: { description: "Missing TAX_CONFIG_VIEW permission" } } }
	},
	"/api/v1/tax-config/{fy}": {
		get: { tags: ["Tax Config"], security: [{ bearerAuth: [] }], summary: "Get tax config for one financial year (read: Admin or TAX_CONFIG_VIEW)", description: "Returns the saved config for the FY, or the built-in statutory default if none is saved. Readable by Admin or any Owner/HR granted TAX_CONFIG_VIEW (read-only view).", parameters: [{ in: "path", name: "fy", required: true, schema: { type: "string", example: "2025-2026" } }], responses: { 200: { description: "Tax config" }, 403: { description: "Missing TAX_CONFIG_VIEW permission" } } },
		put: { tags: ["Tax Config"], security: [{ bearerAuth: [] }], summary: "Create/update tax config for a financial year — ADMIN ONLY (slabs, surcharge, cess, 206AA, std. deduction, 87A rebate)", description: "Admin only. Income-tax rates are set by the Finance Bill and are legally identical for every company in a group, so they cannot be edited per-organisation. Per-company variation (TDS on/off, regime, PF/ESI/PT) lives in /api/v1/statutory-config instead.", parameters: [{ in: "path", name: "fy", required: true, schema: { type: "string", example: "2025-2026" } }], requestBody: { content: { "application/json": { schema: { type: "object" } } } }, responses: { 200: { description: "Saved" }, 403: { description: "Admin only" } } },
		delete: { tags: ["Tax Config"], security: [{ bearerAuth: [] }], summary: "Delete a financial year's tax config, reverting to built-in default — ADMIN ONLY", parameters: [{ in: "path", name: "fy", required: true, schema: { type: "string" } }], responses: { 200: { description: "Deleted" }, 403: { description: "Admin only" } } }
	},

	"/api/v1/tds-challan": {
		get: { tags: ["TDS Challan"], security: [{ bearerAuth: [] }], summary: "List TDS deposit challans", parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }, { in: "query", name: "fy", schema: { type: "string" } }, { in: "query", name: "quarter", schema: { type: "string" } }], responses: { 200: { description: "Challan list" } } },
		post: { tags: ["TDS Challan"], security: [{ bearerAuth: [] }], summary: "Record a new TDS challan (BSR code, CIN, deposit date/amount)", requestBody: { content: { "application/json": { schema: { type: "object" } } } }, responses: { 201: { description: "Created" } } }
	},
	"/api/v1/tds-challan/{id}": {
		put: { tags: ["TDS Challan"], security: [{ bearerAuth: [] }], summary: "Update a TDS challan", parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: { type: "object" } } } }, responses: { 200: { description: "Updated" } } },
		delete: { tags: ["TDS Challan"], security: [{ bearerAuth: [] }], summary: "Delete a TDS challan", parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }], responses: { 200: { description: "Deleted" } } }
	},

	"/api/v1/whatsapp/logs": {
		get: { tags: ["WhatsApp"], security: [{ bearerAuth: [] }], summary: "List WhatsApp message delivery logs for an organization", parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }, { in: "query", name: "status", schema: { type: "string" } }], responses: { 200: { description: "Log list" } } }
	},
	"/api/v1/whatsapp/logs/export": {
		get: { tags: ["WhatsApp"], security: [{ bearerAuth: [] }], summary: "Export WhatsApp message logs (CSV)", parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }], responses: { 200: { description: "CSV export" } } }
	},
	"/api/v1/whatsapp/webhook": {
		get: { tags: ["WhatsApp"], summary: "Pinnacle webhook verification handshake (no auth — Meta/Pinnacle calls this)", responses: { 200: { description: "Verification challenge echoed back" } } },
		post: { tags: ["WhatsApp"], summary: "Pinnacle inbound delivery-status webhook (no auth — Meta/Pinnacle calls this)", requestBody: { content: { "application/json": { schema: { type: "object" } } } }, responses: { 200: { description: "Acknowledged" } } }
	},
});

// ─── Biometric device integration (webhook + native ADMS + HR/Admin monitor) ────────────────
// Plain merge (same pattern as Income Tax / WhatsApp above). Device endpoints are
// machine-to-machine (X-Device-Key / device serial), NOT the user JWT.
Object.assign(options.definition.paths, {
	"/api/v1/biometric/ingest": {
		post: {
			tags: ["Biometric"],
			summary: "Ingest biometric punches (JSON webhook)",
			description: "Machine-to-machine endpoint for a biometric device, cloud gateway (Cams/ZKBioTime), or the DigitalBrandAI pusher agent. Auth: X-Device-Key header (per-org key) — NOT a user JWT. Dedicated-DB tenants also send X-Tenant-Code. Each punch maps to an employee (biometricId, then Emp Code) and is recorded as a check-in/out (auto-paired unless direction given). Idempotent + de-duplicated.",
			parameters: [
				{ in: "header", name: "X-Device-Key", required: true, schema: { type: "string" }, description: "Per-org device secret." },
				{ in: "header", name: "X-Tenant-Code", required: false, schema: { type: "string" }, description: "Only for dedicated-database tenants." },
			],
			requestBody: { required: true, content: { "application/json": { schema: {
				type: "object", required: ["punches"],
				properties: {
					deviceSerial: { type: "string", example: "ZK1234" },
					punches: { type: "array", items: { type: "object", required: ["userId", "time"], properties: {
						userId: { type: "string", example: "1001", description: "Machine User ID -> employee biometricId / empCode." },
						time: { type: "string", example: "2026-07-13T09:02:11+05:30", description: "ISO-8601 with offset; a naive time is read in the org timezone." },
						direction: { type: "string", enum: ["in", "out"], nullable: true, description: "Omit to auto-pair (first punch = in, next = out)." },
						facePhoto: { type: "string", nullable: true, description: "Optional base64/data-URI or URL face image." },
					} } },
				},
			} } } },
			responses: {
				200: { description: "Per-punch results: { success, recorded, total, results:[{ userId, employeeID, status(recorded|skipped|unknown-user|ambiguous-empcode), reason }] }" },
				401: { description: "Missing/invalid X-Device-Key or integration disabled." },
				403: { description: "Webhook channel not enabled for this org (protocol is ADMS-only)." },
			},
		},
	},
	"/iclock/cdata": {
		post: {
			tags: ["Biometric"],
			summary: "Native ZKTeco/eSSL ADMS punch upload (device protocol, text/plain)",
			description: "Device-facing, not JSON. Machines POST tab-delimited ATTLOG rows (PIN<TAB>YYYY-MM-DD HH:MM:SS<TAB>status<TAB>verify). Device identified by SN query param. GET /iclock/cdata?options=all is the init handshake; GET /iclock/getrequest is the heartbeat that also drains server->device commands (time-sync, user-name sync); device acks on POST /iclock/devicecmd. Dedicated-DB tenants use /iclock/{tenantCode}/... . Configured on the device, not called by apps.",
			parameters: [
				{ in: "query", name: "SN", required: true, schema: { type: "string" }, description: "Device serial number." },
				{ in: "query", name: "table", required: false, schema: { type: "string", example: "ATTLOG" } },
			],
			requestBody: { content: { "text/plain": { schema: { type: "string", example: "1001\t2026-07-13 09:02:11\t0\t1" } } } },
			responses: { 200: { description: "Plain-text OK / OK: <n> per the ADMS protocol." } },
		},
	},
	"/api/v1/biometric/admin/devices": {
		get: {
			tags: ["Biometric"], security: [{ bearerAuth: [] }],
			summary: "List registered machines + health (HR/Admin)",
			description: "Registered machines for an org with online status (online = a punch/heartbeat within 15 min). Scoped to the caller's own org subtree.",
			parameters: [{ in: "query", name: "organizationID", required: true, schema: { type: "string" } }],
			responses: { 200: { description: "{ enabled, protocol, devices:[{ serial, name, location, lat, lng, lastSeenAt, online }] }" } },
		},
	},
	"/api/v1/biometric/admin/recent": {
		get: {
			tags: ["Biometric"], security: [{ bearerAuth: [] }],
			summary: "Recent biometric punches (HR/Admin)",
			description: "Biometric-sourced check-ins/outs at this org's devices (incl. visiting group employees) for the last N days.",
			parameters: [
				{ in: "query", name: "organizationID", required: true, schema: { type: "string" } },
				{ in: "query", name: "days", required: false, schema: { type: "integer", default: 1, maximum: 31 } },
			],
			responses: { 200: { description: "{ count, punches:[{ employee, checkIn, checkOut, device, locationName, verificationStatus, crossOrg }] }" } },
		},
	},
	"/api/v1/biometric/admin/sync-users": {
		post: {
			tags: ["Biometric"], security: [{ bearerAuth: [] }],
			summary: "Queue employee id<->name sync to an ADMS device (HR/Admin)",
			description: "Pushes active employees' {PIN, Name} to the device so it displays names; the device pulls them on its next heartbeat. Fingerprint/face templates are enrolled ON the device and cannot be pushed.",
			requestBody: { required: true, content: { "application/json": { schema: {
				type: "object", required: ["organizationID", "serial"],
				properties: { organizationID: { type: "string" }, serial: { type: "string", example: "ZK1234" } },
			} } } },
			responses: { 200: { description: "{ queued }" }, 404: { description: "Device serial not registered for this org." } },
		},
	},
	"/api/v1/biometric/admin/regenerate-key": {
		post: {
			tags: ["Biometric"], security: [{ bearerAuth: [] }],
			summary: "Regenerate the org's webhook device key (HR/Admin)",
			description: "Rotates the per-org X-Device-Key. Scoped to the caller's own org subtree.",
			requestBody: { required: true, content: { "application/json": { schema: {
				type: "object", required: ["organizationID"], properties: { organizationID: { type: "string" } },
			} } } },
			responses: { 200: { description: "{ deviceKey }" } },
		},
	},
});

// ─── Gap-fill pass: endpoints that exist in the frontend's APIsEndpoints.js but had no
// Swagger coverage yet (Letter Engine, Brand Profile, Referral, Talent Pool, Org Owners,
// Probation reports, and a handful of stragglers elsewhere). See routes/*.route.js for the
// source of truth on method/auth for each — this block mirrors them, not the other way round.
Object.assign(options.definition.paths, {
	// ─── Admin - Organization Owners ───────────────────────────────────────────────────────
	"/api/v1/admin/organization/create-owner": {
		post: {
			tags: ["Admin - Organizations"], security: [{ bearerAuth: [] }],
			summary: "Create an Owner account for an organization (Admin only)",
			description: "Creates an HR-tier account with the Owner role for the given organization, optionally also creating a linked Employee profile.",
			requestBody: { required: true, content: { "application/json": { schema: {
				type: "object", required: ["organizationID", "firstname", "email", "password"],
				properties: {
					organizationID: { type: "string" }, firstname: { type: "string" }, lastname: { type: "string" },
					email: { type: "string" }, password: { type: "string", minLength: 6 }, contactnumber: { type: "string" },
					createEmployeeProfile: { type: "boolean" }, employeeRole: { type: "string" },
					department: { type: "string" }, designation: { type: "string" }, aadharNumber: { type: "string" },
					joiningDate: { type: "string", format: "date" }, employeeOrganizationID: { type: "string" },
				},
			} } } },
			responses: { 200: { description: "Owner created" }, 400: { description: "Missing required field" } }
		}
	},
	"/api/v1/admin/organization/{organizationID}/owners": {
		get: {
			tags: ["Admin - Organizations"], security: [{ bearerAuth: [] }],
			summary: "Get an organization's Owner account(s)",
			parameters: [{ in: "path", name: "organizationID", required: true, schema: { type: "string" } }],
			responses: { 200: { description: "Owner(s) list" } }
		},
		patch: {
			tags: ["Admin - Organizations"], security: [{ bearerAuth: [] }],
			summary: "Update an organization's Owner account",
			parameters: [{ in: "path", name: "organizationID", required: true, schema: { type: "string" } }],
			requestBody: { content: { "application/json": { schema: { type: "object" } } } },
			responses: { 200: { description: "Updated" } }
		}
	},
	"/api/v1/admin/organization/{organizationID}/owner-candidates": {
		get: {
			tags: ["Admin - Organizations"], security: [{ bearerAuth: [] }],
			summary: "List existing HR users eligible to be linked as this org's Owner",
			parameters: [{ in: "path", name: "organizationID", required: true, schema: { type: "string" } }],
			responses: { 200: { description: "Candidate list" } }
		}
	},
	"/api/v1/admin/organization/{organizationID}/owners/reset-password": {
		post: {
			tags: ["Admin - Organizations"], security: [{ bearerAuth: [] }],
			summary: "Reset an Owner's password (Admin/HR with ORG_EDIT)",
			parameters: [{ in: "path", name: "organizationID", required: true, schema: { type: "string" } }],
			requestBody: { content: { "application/json": { schema: { type: "object", properties: { newPassword: { type: "string", minLength: 6 } } } } } },
			responses: { 200: { description: "Password reset" } }
		}
	},
	"/api/v1/admin/organization/{organizationID}/owners/add-existing": {
		post: {
			tags: ["Admin - Organizations"], security: [{ bearerAuth: [] }],
			summary: "Attach an existing HR user as this org's Owner",
			parameters: [{ in: "path", name: "organizationID", required: true, schema: { type: "string" } }],
			requestBody: { content: { "application/json": { schema: { type: "object", required: ["hrID"], properties: { hrID: { type: "string" } } } } } },
			responses: { 200: { description: "Owner linked" } }
		}
	},
	"/api/v1/admin/organization/{organizationID}/owners/link-employee": {
		post: {
			tags: ["Admin - Organizations"], security: [{ bearerAuth: [] }],
			summary: "Link an existing Employee record to the Owner's HR account",
			parameters: [{ in: "path", name: "organizationID", required: true, schema: { type: "string" } }],
			requestBody: { content: { "application/json": { schema: { type: "object", required: ["employeeID"], properties: { employeeID: { type: "string" } } } } } },
			responses: { 200: { description: "Linked" } }
		}
	},
	"/api/v1/admin/organization/{organizationID}/owners/sync-passwords": {
		post: {
			tags: ["Admin - Organizations"], security: [{ bearerAuth: [] }],
			summary: "Sync the Owner's HR-account password to their linked Employee login",
			parameters: [{ in: "path", name: "organizationID", required: true, schema: { type: "string" } }],
			responses: { 200: { description: "Passwords synced" } }
		}
	},

	// ─── Brand Profile ──────────────────────────────────────────────────────────────────────
	"/api/v1/brand-profile/meta/options": {
		get: { tags: ["Brand Profile"], security: [{ bearerAuth: [] }], summary: "Enum options for the Brand Profile form", responses: { 200: { description: "Options" } } }
	},
	"/api/v1/brand-profile/all": {
		get: {
			tags: ["Brand Profile"], security: [{ bearerAuth: [] }], summary: "List brand profiles",
			description: "Org-scoped profiles plus any applicable system defaults, each carrying source/inheritedFrom/isOverride (see utils/letterScope.js).",
			parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }],
			responses: { 200: { description: "Brand profiles list" } }
		}
	},
	"/api/v1/brand-profile/{profileID}": {
		get: {
			tags: ["Brand Profile"], security: [{ bearerAuth: [] }], summary: "Get one brand profile",
			parameters: [{ in: "path", name: "profileID", required: true, schema: { type: "string" } }],
			responses: { 200: { description: "Brand profile" }, 404: { description: "Not found" } }
		}
	},
	"/api/v1/brand-profile/create": {
		post: {
			tags: ["Brand Profile"], security: [{ bearerAuth: [] }], summary: "Create a brand profile",
			description: "isSystemDefault:true requires a DigitalBrandAI super-admin; otherwise scoped to the caller's organization.",
			requestBody: { required: true, content: { "application/json": { schema: {
				type: "object", required: ["name"],
				properties: { name: { type: "string" }, isSystemDefault: { type: "boolean" }, active: { type: "boolean" }, isDefault: { type: "boolean" }, sections: { type: "object", description: "Letterhead/footer/signatory section content" } },
			} } } },
			responses: { 200: { description: "Created" }, 400: { description: "Validation error / duplicate name" } }
		}
	},
	"/api/v1/brand-profile/clone/{profileID}": {
		post: {
			tags: ["Brand Profile"], security: [{ bearerAuth: [] }], summary: "Clone a brand profile (e.g. a system default) into the caller's org",
			parameters: [{ in: "path", name: "profileID", required: true, schema: { type: "string" } }],
			responses: { 200: { description: "Cloned" } }
		}
	},
	"/api/v1/brand-profile/update/{profileID}": {
		patch: {
			tags: ["Brand Profile"], security: [{ bearerAuth: [] }], summary: "Update a brand profile",
			parameters: [{ in: "path", name: "profileID", required: true, schema: { type: "string" } }],
			requestBody: { content: { "application/json": { schema: { type: "object" } } } },
			responses: { 200: { description: "Updated" } }
		}
	},
	"/api/v1/brand-profile/{profileID}/default": {
		patch: {
			tags: ["Brand Profile"], security: [{ bearerAuth: [] }], summary: "Set this brand profile as the organization's default",
			parameters: [{ in: "path", name: "profileID", required: true, schema: { type: "string" } }],
			responses: { 200: { description: "Default set" } }
		}
	},
	"/api/v1/brand-profile/delete/{profileID}": {
		delete: {
			tags: ["Brand Profile"], security: [{ bearerAuth: [] }], summary: "Delete a brand profile",
			parameters: [{ in: "path", name: "profileID", required: true, schema: { type: "string" } }],
			responses: { 200: { description: "Deleted" } }
		}
	},

	// ─── Recruitment - Talent Pool (Candidate) ─────────────────────────────────────────────
	"/api/v1/candidate": {
		get: {
			tags: ["Recruitment - Talent Pool"], security: [{ bearerAuth: [] }], summary: "List candidates in the talent pool (RECRUIT_VIEW)",
			parameters: [
				{ in: "query", name: "search", schema: { type: "string" } },
				{ in: "query", name: "tags", schema: { type: "string" }, description: "Comma-separated" },
				{ in: "query", name: "page", schema: { type: "integer" } },
				{ in: "query", name: "limit", schema: { type: "integer" } },
			],
			responses: { 200: { description: "Candidates list" } }
		}
	},
	"/api/v1/candidate/{id}": {
		get: {
			tags: ["Recruitment - Talent Pool"], security: [{ bearerAuth: [] }], summary: "Get one candidate (RECRUIT_VIEW)",
			parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
			responses: { 200: { description: "Candidate" }, 404: { description: "Not found" } }
		},
		patch: {
			tags: ["Recruitment - Talent Pool"], security: [{ bearerAuth: [] }], summary: "Update candidate tags/skills/rating/notes (RECRUIT_PIPELINE_MANAGE)",
			parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
			requestBody: { content: { "application/json": { schema: {
				type: "object",
				properties: { tags: { type: "array", items: { type: "string" } }, skills: { type: "array", items: { type: "string" } }, rating: { type: "number" }, notes: { type: "string" }, preferredLocation: { type: "string" }, noticePeriod: { type: "string" }, noticePeriodNegotiable: { type: "boolean" } },
			} } } },
			responses: { 200: { description: "Updated" }, 404: { description: "Not found" } }
		}
	},

	// ─── Request (Employee self-cancel) ────────────────────────────────────────────────────
	"/api/v1/generate-request/my/{requestID}": {
		delete: {
			tags: ["Request"], security: [{ bearerAuth: [] }],
			summary: "Cancel my own request (Employee)",
			description: "Ownership-scoped to the caller and Pending-only — mirrors the WFH/OD self-cancel pattern.",
			parameters: [{ in: "path", name: "requestID", required: true, schema: { type: "string" } }],
			responses: { 200: { description: "Cancelled" }, 400: { description: "Only pending requests can be cancelled" }, 404: { description: "Not found" } }
		}
	},

	// ─── Recruitment - Jobs / Applications (stragglers) ────────────────────────────────────
	"/api/v1/job/dashboard/analytics": {
		get: { tags: ["Recruitment - Jobs"], security: [{ bearerAuth: [] }], summary: "Recruitment analytics (RECRUIT_VIEW)", parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }], responses: { 200: { description: "Analytics" } } }
	},
	"/api/v1/job/recruitment-settings": {
		get: { tags: ["Recruitment - Jobs"], security: [{ bearerAuth: [] }], summary: "Get recruitment settings (job code format, default recruiters, notifications) (RECRUIT_MANAGE_TEAM)", responses: { 200: { description: "Settings" } } },
		put: { tags: ["Recruitment - Jobs"], security: [{ bearerAuth: [] }], summary: "Update recruitment settings (RECRUIT_MANAGE_TEAM)", requestBody: { content: { "application/json": { schema: { type: "object" } } } }, responses: { 200: { description: "Updated" } } }
	},
	"/api/v1/job-application/bulk-add": {
		post: {
			tags: ["Recruitment - Applications"], security: [{ bearerAuth: [] }],
			summary: "Add multiple candidates to a job's pipeline at once (RECRUIT_PIPELINE_MANAGE)",
			requestBody: { content: { "application/json": { schema: { type: "object", properties: { jobId: { type: "string" }, candidateIDs: { type: "array", items: { type: "string" } } } } } } },
			responses: { 200: { description: "Added" } }
		}
	},

	// ─── Letter Type ────────────────────────────────────────────────────────────────────────
	"/api/v1/letter-type/meta/options": {
		get: { tags: ["Letter Type"], security: [{ bearerAuth: [] }], summary: "Enum registry for letter-type forms (subject types, prompt-field kinds, etc.)", responses: { 200: { description: "Options" } } }
	},
	"/api/v1/letter-type/meta/approver-candidates": {
		get: {
			tags: ["Letter Type"], security: [{ bearerAuth: [] }],
			summary: "Who may approve this org's letters (that org + its ancestors)",
			parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }],
			responses: { 200: { description: "Approver candidates" } }
		}
	},
	"/api/v1/letter-type/all": {
		get: {
			tags: ["Letter Type"], security: [{ bearerAuth: [] }], summary: "List letter types",
			description: "Org-scoped types plus applicable system defaults, each carrying source/inheritedFrom/isOverride.",
			parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }],
			responses: { 200: { description: "Letter types list" } }
		}
	},
	"/api/v1/letter-type/{letterTypeID}": {
		get: {
			tags: ["Letter Type"], security: [{ bearerAuth: [] }], summary: "Get one letter type",
			parameters: [{ in: "path", name: "letterTypeID", required: true, schema: { type: "string" } }],
			responses: { 200: { description: "Letter type" }, 404: { description: "Not found" } }
		}
	},
	"/api/v1/letter-type/create": {
		post: {
			tags: ["Letter Type"], security: [{ bearerAuth: [] }], summary: "Create a letter type",
			description: "isSystemDefault:true requires a DigitalBrandAI super-admin. `key` is lowercase snake_case (e.g. deputation_letter).",
			requestBody: { required: true, content: { "application/json": { schema: {
				type: "object", required: ["key", "label"],
				properties: { key: { type: "string" }, label: { type: "string" }, isSystemDefault: { type: "boolean" }, subjectType: { type: "string", enum: ["Employee", "Candidate"] }, promptFields: { type: "array", items: { type: "object" } }, policy: { type: "object" } },
			} } } },
			responses: { 200: { description: "Created" }, 400: { description: "Validation error" } }
		}
	},
	"/api/v1/letter-type/clone/{letterTypeID}": {
		post: {
			tags: ["Letter Type"], security: [{ bearerAuth: [] }], summary: "Clone a letter type (only sanctioned way to 'edit' a system default) into the caller's org",
			parameters: [{ in: "path", name: "letterTypeID", required: true, schema: { type: "string" } }],
			responses: { 200: { description: "Cloned" } }
		}
	},
	"/api/v1/letter-type/update/{letterTypeID}": {
		patch: {
			tags: ["Letter Type"], security: [{ bearerAuth: [] }], summary: "Update a letter type",
			parameters: [{ in: "path", name: "letterTypeID", required: true, schema: { type: "string" } }],
			requestBody: { content: { "application/json": { schema: { type: "object" } } } },
			responses: { 200: { description: "Updated" } }
		}
	},
	"/api/v1/letter-type/delete/{letterTypeID}": {
		delete: {
			tags: ["Letter Type"], security: [{ bearerAuth: [] }], summary: "Delete a letter type",
			parameters: [{ in: "path", name: "letterTypeID", required: true, schema: { type: "string" } }],
			responses: { 200: { description: "Deleted" } }
		}
	},

	// ─── Letter Config ──────────────────────────────────────────────────────────────────────
	"/api/v1/letter-config": {
		get: {
			tags: ["Letter Config"], security: [{ bearerAuth: [] }], summary: "Get letter config for an org (LETTER_CONFIG)",
			parameters: [{ in: "query", name: "organizationID", schema: { type: "string" }, description: "Own org by default; a child org within scope if passed" }],
			responses: { 200: { description: "Letter config" } }
		},
		put: {
			tags: ["Letter Config"], security: [{ bearerAuth: [] }], summary: "Replace letter config — numbering + signatories (LETTER_CONFIG)",
			description: "`signatories` REPLACES the whole array; always send the complete list.",
			requestBody: { content: { "application/json": { schema: { type: "object" } } } },
			responses: { 200: { description: "Updated" } }
		}
	},

	// ─── Letter Automation ──────────────────────────────────────────────────────────────────
	"/api/v1/letter-automation/map": {
		get: { tags: ["Letter Automation"], security: [{ bearerAuth: [] }], summary: "Every lifecycle event × the letters bound to it, with health + last-fired (LETTER_TEMPLATE_MANAGE)", responses: { 200: { description: "Automation map" } } }
	},
	"/api/v1/letter-automation/runs": {
		get: {
			tags: ["Letter Automation"], security: [{ bearerAuth: [] }], summary: "Automation run history (LETTER_TEMPLATE_MANAGE)",
			description: "Dry runs excluded unless asked for.",
			parameters: [{ in: "query", name: "includeDryRuns", schema: { type: "string", enum: ["1", "true"] } }],
			responses: { 200: { description: "Run history" } }
		}
	},
	"/api/v1/letter-automation/dry-run": {
		post: {
			tags: ["Letter Automation"], security: [{ bearerAuth: [] }], summary: "Test what would happen if an event fired right now — issues nothing (LETTER_TEMPLATE_MANAGE)",
			requestBody: { content: { "application/json": { schema: { type: "object", required: ["event"], properties: { event: { type: "string" }, employeeID: { type: "string" } } } } } },
			responses: { 200: { description: "Dry-run result" } }
		}
	},
	"/api/v1/letter-automation/binding/{letterTypeID}": {
		patch: {
			tags: ["Letter Automation"], security: [{ bearerAuth: [] }], summary: "Pause/resume a letter's auto-trigger, or bind it to a different event (LETTER_TEMPLATE_MANAGE)",
			parameters: [{ in: "path", name: "letterTypeID", required: true, schema: { type: "string" } }],
			requestBody: { content: { "application/json": { schema: { type: "object", properties: { enabled: { type: "boolean" }, event: { type: "string" } } } } } },
			responses: { 200: { description: "Updated" } }
		}
	},

	// ─── Letter Gallery ─────────────────────────────────────────────────────────────────────

	// ─── Letter (Issued) — HR/Admin ─────────────────────────────────────────────────────────
	"/api/v1/letter/all": {
		get: { tags: ["Letter"], security: [{ bearerAuth: [] }], summary: "List issued letters (LETTER_VIEW)", parameters: [{ in: "query", name: "organizationID", schema: { type: "string" } }, { in: "query", name: "status", schema: { type: "string" } }], responses: { 200: { description: "Issued letters list" } } }
	},
	"/api/v1/letter/{letterID}": {
		get: { tags: ["Letter"], security: [{ bearerAuth: [] }], summary: "Get one issued letter (LETTER_VIEW)", parameters: [{ in: "path", name: "letterID", required: true, schema: { type: "string" } }], responses: { 200: { description: "Issued letter" }, 404: { description: "Not found" } } }
	},
	"/api/v1/letter/issue": {
		post: {
			tags: ["Letter"], security: [{ bearerAuth: [] }], summary: "Issue one letter to an employee or candidate (LETTER_ISSUE)",
			description: "Fields are validated explicitly server-side, never spread from the body.",
			requestBody: { required: true, content: { "application/json": { schema: {
				type: "object", required: ["letterTypeID"],
				properties: { letterTypeID: { type: "string" }, templateID: { type: "string" }, brandProfileID: { type: "string" }, employeeID: { type: "string" }, jobApplicationID: { type: "string" }, candidateID: { type: "string" }, promptValues: { type: "object" } },
			} } } },
			responses: { 200: { description: "Issued" }, 400: { description: "Validation error" } }
		}
	},
	"/api/v1/letter/issue-bulk": {
		post: {
			tags: ["Letter"], security: [{ bearerAuth: [] }], summary: "Issue one letter type to many recipients (LETTER_ISSUE)",
			description: "Same authority as single issue. Returns a per-recipient report — a partial failure is the normal case, not an error.",
			requestBody: { required: true, content: { "application/json": { schema: {
				type: "object", required: ["letterTypeID"],
				properties: { letterTypeID: { type: "string" }, templateID: { type: "string" }, brandProfileID: { type: "string" }, employeeIDs: { type: "array", items: { type: "string" } }, jobApplicationIDs: { type: "array", items: { type: "string" } }, promptValues: { type: "object" }, overrides: { type: "object" } },
			} } } },
			responses: { 200: { description: "Per-recipient report" } }
		}
	},
	"/api/v1/letter/ctc-preview": {
		post: {
			tags: ["Letter"], security: [{ bearerAuth: [] }], summary: "Price typed salary-component amounts for the annexure form — read-only, nothing issued (LETTER_ISSUE)",
			requestBody: { content: { "application/json": { schema: {
				type: "object",
				properties: { components: { type: "array", items: { type: "object" } }, employeeID: { type: "string" }, organizationID: { type: "string" } },
			} } } },
			responses: { 200: { description: "{ ok, ...breakup } — ok:false with a reason is a normal 200 while the form is still being filled" } }
		}
	},
	"/api/v1/letter/{letterID}/approve": {
		patch: { tags: ["Letter"], security: [{ bearerAuth: [] }], summary: "Approve a letter pending approval (LETTER_APPROVE)", parameters: [{ in: "path", name: "letterID", required: true, schema: { type: "string" } }], responses: { 200: { description: "Approved" } } }
	},
	"/api/v1/letter/{letterID}/reject": {
		patch: {
			tags: ["Letter"], security: [{ bearerAuth: [] }], summary: "Reject a letter pending approval (LETTER_APPROVE)",
			parameters: [{ in: "path", name: "letterID", required: true, schema: { type: "string" } }],
			requestBody: { content: { "application/json": { schema: { type: "object", required: ["reason"], properties: { reason: { type: "string" } } } } } },
			responses: { 200: { description: "Rejected" } }
		}
	},
	"/api/v1/letter/{letterID}/materialize": {
		post: {
			tags: ["Letter"], security: [{ bearerAuth: [] }], summary: "Server-renders the letter's own stored HTML into a real text PDF (LETTER_VIEW)",
			description: "Preferred over /attach — no browser rasterization, ~30 KB instead of an 8–15 MB image. Idempotent.",
			parameters: [{ in: "path", name: "letterID", required: true, schema: { type: "string" } }],
			responses: { 200: { description: "Materialized" }, 409: { description: "Deployment configured for client-side PDF mode — use /attach instead" } }
		}
	},
	"/api/v1/letter/materialize-pending": {
		post: { tags: ["Letter"], security: [{ bearerAuth: [] }], summary: "Materialize every issued letter that is still missing its PDF, in one call (LETTER_VIEW)", responses: { 200: { description: "Batch result" } } }
	},
	"/api/v1/letter/{letterID}/attach": {
		post: {
			tags: ["Letter"], security: [{ bearerAuth: [] }], summary: "Fallback: attach a browser-rasterized PDF for an issued letter (LETTER_VIEW)",
			description: "Used only when LETTER_PDF_MODE=client (materialize reports 409).",
			parameters: [{ in: "path", name: "letterID", required: true, schema: { type: "string" } }],
			requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object", required: ["file"], properties: { file: { type: "string", format: "binary" } } } } } },
			responses: { 200: { description: "Attached" } }
		}
	},

	// ─── Letter — Employee self-service ("My Letters") ─────────────────────────────────────
	"/api/v1/letter/my": {
		get: {
			tags: ["Letter - Employee"], security: [{ bearerAuth: [] }], summary: "My issued letters",
			description: "Scoped to subject.employeeID === caller in the query — only letters actually issued (never draft/pending-approval).",
			responses: { 200: { description: "My letters list" } }
		}
	},
	"/api/v1/letter/my/{letterID}": {
		get: { tags: ["Letter - Employee"], security: [{ bearerAuth: [] }], summary: "Get one of my issued letters", parameters: [{ in: "path", name: "letterID", required: true, schema: { type: "string" } }], responses: { 200: { description: "Letter" }, 404: { description: "Not found" } } }
	},
	"/api/v1/letter/my/{letterID}/acknowledge": {
		post: {
			tags: ["Letter - Employee"], security: [{ bearerAuth: [] }], summary: "E-sign / acknowledge my letter",
			description: "Records a typed full name with time and IP.",
			parameters: [{ in: "path", name: "letterID", required: true, schema: { type: "string" } }],
			requestBody: { content: { "application/json": { schema: { type: "object", required: ["signedName"], properties: { signedName: { type: "string" } } } } } },
			responses: { 200: { description: "Acknowledged" } }
		}
	},
	"/api/v1/letter/my/{letterID}/materialize": {
		post: { tags: ["Letter - Employee"], security: [{ bearerAuth: [] }], summary: "Server-render my letter's PDF (preferred over /attach)", parameters: [{ in: "path", name: "letterID", required: true, schema: { type: "string" } }], responses: { 200: { description: "Materialized" } } }
	},
	"/api/v1/letter/my/{letterID}/attach": {
		post: {
			tags: ["Letter - Employee"], security: [{ bearerAuth: [] }], summary: "Fallback: attach a browser-rasterized PDF for my letter",
			parameters: [{ in: "path", name: "letterID", required: true, schema: { type: "string" } }],
			requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object", required: ["file"], properties: { file: { type: "string", format: "binary" } } } } } },
			responses: { 200: { description: "Attached" } }
		}
	},

	// ─── Notifications ──────────────────────────────────────────────────────────────────────
	"/api/v1/notifications/config/{orgID}/digest-recipients": {
		get: {
			tags: ["Notifications"], security: [{ bearerAuth: [] }],
			summary: "Get the WhatsApp/attendance-digest recipient list for an org (ROLE_MANAGE or Admin)",
			parameters: [{ in: "path", name: "orgID", required: true, schema: { type: "string" } }],
			responses: { 200: { description: "Digest recipients" } }
		}
	},

	// ─── Probation — bulk / policy / reports ───────────────────────────────────────────────
	"/api/v1/probation/bulk": {
		post: {
			tags: ["Probation"], security: [{ bearerAuth: [] }], summary: "Confirm/extend/terminate multiple employees' probation in one call (PROBATION_MANAGE)",
			requestBody: { content: { "application/json": { schema: { type: "object", properties: { employeeIDs: { type: "array", items: { type: "string" } }, action: { type: "string", enum: ["Confirm", "Extend", "Terminate"] } } } } } },
			responses: { 200: { description: "Bulk result" } }
		}
	},
	"/api/v1/probation/policy/{employeeId}": {
		get: {
			tags: ["Probation"], security: [{ bearerAuth: [] }], summary: "Resolve the org's probation policy that applies to this employee (PROBATION_MANAGE)",
			parameters: [{ in: "path", name: "employeeId", required: true, schema: { type: "string" } }],
			responses: { 200: { description: "Policy" } }
		}
	},
	"/api/v1/probation/notice-period/{employeeId}": {
		patch: {
			tags: ["Probation"], security: [{ bearerAuth: [] }], summary: "Update an employee's notice-period override (PROBATION_MANAGE)",
			parameters: [{ in: "path", name: "employeeId", required: true, schema: { type: "string" } }],
			requestBody: { content: { "application/json": { schema: { type: "object" } } } },
			responses: { 200: { description: "Updated" } }
		}
	},
	"/api/v1/probation/reports/manager-review": {
		get: { tags: ["Probation"], security: [{ bearerAuth: [] }], summary: "Report: manager CONFIRM/EXTEND/TERMINATE recommendations vs outcome (PROBATION_MANAGE)", responses: { 200: { description: "Report rows" } } }
	},
	"/api/v1/probation/reports/summary": {
		get: { tags: ["Probation"], security: [{ bearerAuth: [] }], summary: "Probation summary counts (PROBATION_MANAGE)", responses: { 200: { description: "Summary" } } }
	},
	"/api/v1/probation/reports/register": {
		get: {
			tags: ["Probation"], security: [{ bearerAuth: [] }], summary: "Row-level probation register — also powers Upcoming Confirmations via ?dueWithin=N (PROBATION_MANAGE)",
			parameters: [{ in: "query", name: "dueWithin", schema: { type: "integer" }, description: "Days" }],
			responses: { 200: { description: "Register rows" } }
		}
	},
	"/api/v1/probation/reports/extensions": {
		get: { tags: ["Probation"], security: [{ bearerAuth: [] }], summary: "Flattened extension-event log (PROBATION_MANAGE)", responses: { 200: { description: "Extension log" } } }
	},
	"/api/v1/probation/reports/history/{employeeId}": {
		get: {
			tags: ["Probation"], security: [{ bearerAuth: [] }], summary: "One employee's full probation history (PROBATION_MANAGE)",
			parameters: [{ in: "path", name: "employeeId", required: true, schema: { type: "string" } }],
			responses: { 200: { description: "History" } }
		}
	},

	// ─── Referral (Employee self-service) ──────────────────────────────────────────────────
	"/api/v1/referral/jobs": {
		get: { tags: ["Referral"], security: [{ bearerAuth: [] }], summary: "List jobs open for employee referral", responses: { 200: { description: "Referable jobs" } } }
	},
	"/api/v1/referral/my": {
		get: { tags: ["Referral"], security: [{ bearerAuth: [] }], summary: "My submitted referrals and their pipeline status", responses: { 200: { description: "My referrals" } } }
	},
	"/api/v1/referral": {
		post: {
			tags: ["Referral"], security: [{ bearerAuth: [] }], summary: "Refer a candidate for a job",
			requestBody: { required: true, content: { "multipart/form-data": { schema: {
				type: "object", required: ["jobId", "candidateName", "resume"],
				properties: { jobId: { type: "string" }, candidateName: { type: "string" }, candidateEmail: { type: "string" }, candidatePhone: { type: "string" }, experience: { type: "string" }, notes: { type: "string" }, resume: { type: "string", format: "binary" } },
			} } } },
			responses: { 200: { description: "Referral submitted" } }
		}
	},

	// ─── Salary / Salary Sets ───────────────────────────────────────────────────────────────
	"/api/v1/salary/ctc-preview": {
		post: {
			tags: ["Salary"], security: [{ bearerAuth: [] }], summary: "Live CTC pricing while the Create/Update Salary dialog is being filled in — read-only (PAYROLL_EDIT)",
			requestBody: { content: { "application/json": { schema: { type: "object" } } } },
			responses: { 200: { description: "Priced break-up" } }
		}
	},
	"/api/v1/salary/{salaryID}/ctc": {
		get: {
			tags: ["Salary"], security: [{ bearerAuth: [] }], summary: "CTC for one saved salary record (PAYROLL_VIEW)",
			description: "Serves the stored value, or lazily prices + backfills it for records saved before CTC pricing existed (Bulk Onboard / legacy).",
			parameters: [{ in: "path", name: "salaryID", required: true, schema: { type: "string" } }],
			responses: { 200: { description: "CTC break-up" } }
		}
	},
	"/api/v1/salary-set/statutory-base": {
		patch: {
			tags: ["Salary Sets"], security: [{ bearerAuth: [] }], summary: "Bulk-set which components form the PF/ESI wage base (Statutory Config page) (PAYROLL_EDIT)",
			requestBody: { content: { "application/json": { schema: { type: "object" } } } },
			responses: { 200: { description: "Updated" } }
		}
	},

	// ─── Template Management — block builders ──────────────────────────────────────────────
	"/api/v1/template/blocks/catalog": {
		get: { tags: ["Template Management"], security: [{ bearerAuth: [] }], summary: "Letter block-builder catalog (Phase 2)", responses: { 200: { description: "Block catalog" } } }
	},
	"/api/v1/template/blocks/preview": {
		post: {
			tags: ["Template Management"], security: [{ bearerAuth: [] }], summary: "Render unsaved letter blocks for the builder's live preview — persists nothing",
			requestBody: { content: { "application/json": { schema: { type: "object" } } } },
			responses: { 200: { description: "Rendered HTML" } }
		}
	},
	"/api/v1/template/payslip-blocks/catalog": {
		get: { tags: ["Template Management"], security: [{ bearerAuth: [] }], summary: "Payslip/Tax-slip block-builder catalog", responses: { 200: { description: "Block catalog" } } }
	},
	"/api/v1/template/payslip-blocks/preview": {
		post: {
			tags: ["Template Management"], security: [{ bearerAuth: [] }], summary: "Render unsaved payslip/tax-slip blocks for the builder's live preview — persists nothing",
			requestBody: { content: { "application/json": { schema: { type: "object" } } } },
			responses: { 200: { description: "Rendered HTML" } }
		}
	},

	// ─── Visit Tracking ─────────────────────────────────────────────────────────────────────
	"/api/v1/visit-schedule/bulk-verify": {
		patch: {
			tags: ["Visit Tracking - Schedules"], security: [{ bearerAuth: [] }], summary: "Bulk-verify multiple visit reports at once (Manager / HR / Admin)",
			description: "Approves/rejects up to 500 visits in one call. Each is authorised individually — a partial-permission selection updates what it may and reports the rest as `skipped` instead of failing the whole batch. Visits still `status: 'Visit-Started'` (in progress) are skipped with reason `'Still in progress'`, same as the single-verify endpoint's 400.",
			requestBody: {
				required: true,
				content: { "application/json": { schema: {
					type: "object",
					required: ["ids", "verificationStatus"],
					properties: {
						ids: { type: "array", items: { type: "string" }, description: "VisitSchedule _ids, max 500" },
						verificationStatus: { type: "string", enum: ["Verified", "Rejected"] },
						comment: { type: "string" }
					}
				} } }
			},
			responses: {
				200: { description: "Bulk result", content: { "application/json": { schema: { type: "object", properties: {
					success: { type: "boolean" }, message: { type: "string" },
					data: { type: "object", properties: {
						updated: { type: "number" },
						updatedIDs: { type: "array", items: { type: "string" } },
						skipped: { type: "array", items: { type: "object", properties: { id: { type: "string" }, reason: { type: "string" } } } }
					} }
				} } } } },
				400: { description: "verificationStatus missing/invalid, or ids not a non-empty array / over 500" },
				403: { description: "Not authorized" }
			}
		}
	},
});

export const employeeSwaggerSpec = swaggerJsdoc(options);
