import express from 'express';
import {
    HandleGetNotifications,
    HandleMarkRead,
    HandleMarkAllRead,
    HandleCreateNotification,
    HandleUpdateNotification,
    HandleDeleteNotification,
    HandleGetAllAdmin,
    HandleGetNotificationConfig,
    HandleUpdateNotificationConfig,
    HandleGetDigestRecipients,
    HandleGetCompletedTours,
    HandleCompleteTour,
    HandleSendTestPushToEmployee,
    HandleSendTestWhatsApp,
    HandleRefreshFcmToken,
} from '../controllers/AppNotification.controller.js';
import { VerifyToken, VerifyAdminToken, VerifyHRorAdminToken, VerifyEmployeeToken } from '../middlewares/Auth.middleware.js';
import { authorizeOrRole } from '../middlewares/authorizePermission.js';

const router = express.Router();

// Specific routes FIRST (before /:id wildcard)
// Admin management
router.get("/admin", VerifyAdminToken, HandleGetAllAdmin);

// Any authenticated user — mark read
router.patch("/read", VerifyHRorAdminToken, HandleMarkRead);
router.patch("/read-all", VerifyHRorAdminToken, HandleMarkAllRead);

// Tour completion (any authenticated user)
router.get("/tours", VerifyHRorAdminToken, HandleGetCompletedTours);
router.post("/tours", VerifyHRorAdminToken, HandleCompleteTour);

// Any authenticated user — fetch notifications
router.get("/", VerifyHRorAdminToken, HandleGetNotifications);

// Notification config per org — real Admin (any org) OR an Owner-tier HR user with
// ROLE_MANAGE (own org tree only, enforced inside the controllers via guardOrgScope).
router.get("/config/:orgID", VerifyHRorAdminToken, authorizeOrRole("ROLE_MANAGE", "Admin"), HandleGetNotificationConfig);
router.get("/config/:orgID/digest-recipients", VerifyHRorAdminToken, authorizeOrRole("ROLE_MANAGE", "Admin"), HandleGetDigestRecipients);
router.patch("/config/:orgID", VerifyHRorAdminToken, authorizeOrRole("ROLE_MANAGE", "Admin"), HandleUpdateNotificationConfig);

// Test push to specific employee (Admin diagnostic)
router.post("/test-push/:employeeId", VerifyAdminToken, HandleSendTestPushToEmployee);

// Test WhatsApp send (Admin diagnostic — returns Pinnacle raw response)
router.post("/test-whatsapp", VerifyAdminToken, HandleSendTestWhatsApp);

// Mobile-app calls this on every login / foreground / token-refresh — registers/refreshes
// the FCM token for the caller's device. Any authenticated role (Employee/Manager/HR/Admin).
router.post("/refresh-fcm-token", VerifyToken, HandleRefreshFcmToken);

// Admin CRUD (parameterized — must be LAST)
router.post("/", VerifyAdminToken, HandleCreateNotification);
router.patch("/:id", VerifyAdminToken, HandleUpdateNotification);
router.delete("/:id", VerifyAdminToken, HandleDeleteNotification);

export default router;
