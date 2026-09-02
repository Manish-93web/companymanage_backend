import express from "express"
import {
    HandleCreateNotice, HandleAllNotice, HandleNotice, HandleUpdateNotice, HandleDeleteNotice,
    HandleAcknowledgeNotice, HandleNoticeAcknowledgments, HandleNoticeChannels,
} from "../controllers/Notice.controller.js"
import { VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js"
import { authorizeOrRole } from "../middlewares/authorizePermission.js"

const router = express.Router()

// Anyone who can WRITE a notice; anyone who can READ one. Kept as named constants because
// five routes repeat them and a role added to one list but not the other is invisible.
const CAN_MANAGE = ["NOTICE_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"]
const CAN_READ   = ["NOTICE_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Employee", "Manager", "HR"]

// Manage routes: keep every prior role (incl. Manager) AND add NOTICE_MANAGE holders
// (e.g. an employee assigned a role that grants it). Reads already allow Employee.
router.post("/create-notice", VerifyHRorAdminToken, authorizeOrRole(...CAN_MANAGE), HandleCreateNotice)

router.get("/all/", VerifyHRorAdminToken, authorizeOrRole(...CAN_READ), HandleAllNotice)

// ⚠️ Static segments BEFORE "/:noticeID", or Express matches "channels" as a notice id and
// every call to it 404s on a CastError instead of reaching the handler.
router.get("/channels", VerifyHRorAdminToken, authorizeOrRole(...CAN_MANAGE), HandleNoticeChannels)

// Acknowledgment stats are a management read (who has NOT read the compliance notice), so
// they sit behind the manage gate rather than the read gate.
router.get("/:noticeID/acknowledgments", VerifyHRorAdminToken, authorizeOrRole(...CAN_MANAGE), HandleNoticeAcknowledgments)

// The employee's own acknowledgement. Read-gated, not manage-gated — acknowledging is
// something every recipient does; the handler re-checks that they are actually a recipient.
router.post("/:noticeID/acknowledge", VerifyHRorAdminToken, authorizeOrRole(...CAN_READ), HandleAcknowledgeNotice)

router.get("/:noticeID", VerifyHRorAdminToken, authorizeOrRole(...CAN_READ), HandleNotice)

router.patch("/update-notice", VerifyHRorAdminToken, authorizeOrRole(...CAN_MANAGE), HandleUpdateNotice)

router.delete("/delete-notice/:noticeID", VerifyHRorAdminToken, authorizeOrRole(...CAN_MANAGE), HandleDeleteNotice)


export default router
