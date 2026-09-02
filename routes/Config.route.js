import express from "express"
import { HandleGetEnums } from "../controllers/Config.controller.js"

const router = express.Router()

// Public to any authenticated user — these are not secrets, just shared enum values.
// Frontend fetches once on app boot and caches in Redux for all dropdowns.
router.get("/enums", HandleGetEnums)

export default router
