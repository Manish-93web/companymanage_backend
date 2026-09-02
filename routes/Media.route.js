import express from "express";
import { HandleServeMedia } from "../controllers/SecureFile.controller.js";

const router = express.Router();

// GET /api/v1/media?ref=<blobRef>&exp=<unixSec>&sig=<hmac>
// PUBLIC — the signed query string is the authorization (see utils/mediaUrl.js).
// Serves <img>-loadable images (selfies, logos) from the private blob container.
router.get("/", HandleServeMedia);

export default router;
