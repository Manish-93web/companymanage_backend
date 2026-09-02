import express from 'express';
import {
    HandleCreateCalendar,
    HandleListCalendars,
    HandleListActiveCalendars,
    HandleGetCalendar,
    HandleUpdateCalendar,
    HandleDeleteCalendar,
    HandleCreateAssignment,
    HandleListAssignments,
    HandleUpdateAssignment,
    HandleDeleteAssignment,
    HandlePreviewAssignments,
    HandleGetResolvedHolidays,
    HandleListWorkLocations,
    HandleGetRestrictedHolidays,
    HandleClaimRestrictedHoliday,
    HandleReleaseRestrictedHoliday,
} from '../controllers/HolidayCalendar.controller.js';
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
// authorizeOrRole keeps every legacy role working AND admits any RBAC role holding
// the key — a permitted EMPLOYEE has req.Role = their EMrole, which never matches
// the fixed HR-* strings. See docs/ORG_SCOPE.md §7 rule 5.
import { authorizeOrRole } from '../middlewares/authorizePermission.js';

const router = express.Router();

// Reuses HOLIDAY_MANAGE — a calendar IS the yearly holiday calendar that key names.
const MANAGE = authorizeOrRole("HOLIDAY_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin");
const READ = authorizeOrRole("HOLIDAY_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "HR");
// Restricted holidays are claimed BY the employee, so "Employee" must be admitted.
const SELF_SERVICE = authorizeOrRole("HOLIDAY_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "HR", "Employee");

// ⚠️ EVERY literal path below MUST stay above the `/:calendarID` block — Express
// matches in declaration order, so a later wildcard would swallow `/active`,
// `/assignments`, `/preview`, `/work-locations` and `/restricted/...`.

// Calendars — collection routes
router.post('/create', VerifyHRorAdminToken, MANAGE, HandleCreateCalendar);
router.get('/all', VerifyHRorAdminToken, READ, HandleListCalendars);
router.get('/active', VerifyHRorAdminToken, SELF_SERVICE, HandleListActiveCalendars);

// Assignments
router.post('/assignments', VerifyHRorAdminToken, MANAGE, HandleCreateAssignment);
router.get('/assignments', VerifyHRorAdminToken, READ, HandleListAssignments);
router.put('/assignments/:assignmentID', VerifyHRorAdminToken, MANAGE, HandleUpdateAssignment);
router.delete('/assignments/:assignmentID', VerifyHRorAdminToken, MANAGE, HandleDeleteAssignment);

// Who resolves to what — runs the real resolver, not a second implementation
router.get('/preview', VerifyHRorAdminToken, READ, HandlePreviewAssignments);
// POST, not GET — the caller is a batch of employee ids that can run into the hundreds
// for a large org's attendance grid, which risks GET's URL-length limits.
// SELF_SERVICE, not READ — a plain Employee's own My Attendance Calendar
// (EmployeeAttendanceScheduler.jsx) calls this to resolve THEIR OWN holiday list;
// READ excludes "Employee", which silently broke holiday badging on that page for
// any employee with no PermissionAssignment (the fail-closed branch of authorize()).
router.post('/resolved', VerifyHRorAdminToken, SELF_SERVICE, HandleGetResolvedHolidays);
router.get('/work-locations', VerifyHRorAdminToken, READ, HandleListWorkLocations);

// Restricted (floating) holidays — employee self-service
router.get('/restricted', VerifyHRorAdminToken, SELF_SERVICE, HandleGetRestrictedHolidays);
router.post('/restricted/:holidayID/claim', VerifyHRorAdminToken, SELF_SERVICE, HandleClaimRestrictedHoliday);
router.delete('/restricted/:holidayID/claim', VerifyHRorAdminToken, SELF_SERVICE, HandleReleaseRestrictedHoliday);

// Single calendar by id — MUST BE LAST
router.get('/:calendarID', VerifyHRorAdminToken, READ, HandleGetCalendar);
router.put('/:calendarID', VerifyHRorAdminToken, MANAGE, HandleUpdateCalendar);
router.delete('/:calendarID', VerifyHRorAdminToken, MANAGE, HandleDeleteCalendar);

export default router;
