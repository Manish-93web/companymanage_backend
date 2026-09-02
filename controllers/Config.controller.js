import { ALL_ENUMS } from "../config/enums.js"

// GET /api/v1/config/enums
// Returns all shared enum values — the frontend caches these and uses them for dropdowns
// so a schema change (e.g., adding a new SalarySet category) propagates to every UI dropdown
// without any frontend code change.
export const HandleGetEnums = async (_req, res) => {
    return res.status(200).json({ success: true, data: ALL_ENUMS })
}
