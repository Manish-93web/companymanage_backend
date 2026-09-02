import express from "express";
import { HandleServeSecureFile } from "../controllers/SecureFile.controller.js";
import { VerifyAnyAuthenticatedUser } from "../middlewares/Auth.middleware.js";

const router = express.Router();

// GET /api/v1/secure-file?path=/uploads/tax-proofs/<id>/<file>
// Authenticated + ownership-checked delivery of sensitive documents.
router.get("/", VerifyAnyAuthenticatedUser, HandleServeSecureFile);

export default router;
