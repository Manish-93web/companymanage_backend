import express from 'express';
import {
    HandleWhatsAppWebhook,
    HandleWhatsAppWebhookVerify,
    HandleGetWhatsAppLogs,
    HandleExportWhatsAppLogs,
} from '../controllers/WhatsApp.controller.js';
import { VerifyAdminToken } from '../middlewares/Auth.middleware.js';

const router = express.Router();

// Pinnacle delivery status webhook — PUBLIC (external provider posts here).
// Protect with PINNACLE_WEBHOOK_SECRET (?token= or x-webhook-token header) if set.
router.get("/webhook", HandleWhatsAppWebhookVerify);
router.post("/webhook", HandleWhatsAppWebhook);

// Admin: per-org WhatsApp analytics + message log
router.get("/logs", VerifyAdminToken, HandleGetWhatsAppLogs);
router.get("/logs/export", VerifyAdminToken, HandleExportWhatsAppLogs);

export default router;
