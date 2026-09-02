import express from "express";
import { VerifyAnyAuthenticatedUser } from "../middlewares/Auth.middleware.js";
import { HandleGetBranding } from "../controllers/Branding.controller.js";

const router = express.Router();

// Effective branding for the caller's org (walks parent tree for inheritance).
// Any logged-in user can read — branding is non-sensitive UI metadata.
router.get("/", VerifyAnyAuthenticatedUser, HandleGetBranding);

export default router;
