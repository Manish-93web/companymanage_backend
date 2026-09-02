import express from "express"
import {
    HandleGetMyTeam,
    HandleGetManagerStats,
    HandleManagerDashboard,
    HandleUpdateTeamWeeklyOffs,
    HandleUpdateTeamMember,
    HandleBulkUpdateTeamWeeklyOffs,
    HandleGetOrganizationAttendance,
    GetTeamLeaveCalendar,
    GetTeamLeaveBalances,
    SubmitManagerProbationReview,
    InitiateSeparation,
    GetTeamAttendanceHeatmap,
    HandleGetEmployeeSnapshot
} from "../controllers/Manager.controller.js"
import {
    CreateDelegation,
    GetMyDelegations,
    UpdateDelegation,
    RevokeDelegation
} from "../controllers/ApprovalDelegation.controller.js"
import { VerifyEmployeeToken } from "../middlewares/Auth.middleware.js"

const router = express.Router()

router.get("/dashboard", VerifyEmployeeToken, HandleManagerDashboard)
router.get("/get-my-team", VerifyEmployeeToken, HandleGetMyTeam)
router.get("/get-manager-stats", VerifyEmployeeToken, HandleGetManagerStats)
router.patch("/update-team-weekly-offs", VerifyEmployeeToken, HandleUpdateTeamWeeklyOffs)
router.patch("/bulk-update-weekly-offs", VerifyEmployeeToken, HandleBulkUpdateTeamWeeklyOffs)
router.patch("/update-team-member", VerifyEmployeeToken, HandleUpdateTeamMember)
router.get("/organization-attendance", VerifyEmployeeToken, HandleGetOrganizationAttendance)

// Team Leave Calendar — approved leaves for the manager's team in a given month
router.get("/team/leave-calendar", VerifyEmployeeToken, GetTeamLeaveCalendar)

// Team Leave Balances — allocation vs taken for every team member
router.get("/team/leave-balances", VerifyEmployeeToken, GetTeamLeaveBalances)

// Attendance Heatmap — manager scope (own team only)
router.get("/team/attendance-heatmap", VerifyEmployeeToken, GetTeamAttendanceHeatmap)

// Employee Snapshot — Info / Attendance / Monthly Performance for one or many empId(s)
// Powers the mobile employee-detail screen. Manager-scoped (team members + self).
router.get("/employee-snapshot", VerifyEmployeeToken, HandleGetEmployeeSnapshot)

// Approval Delegation CRUD
router.post("/delegations", VerifyEmployeeToken, CreateDelegation)
router.get("/delegations", VerifyEmployeeToken, GetMyDelegations)
router.patch("/delegations/:id", VerifyEmployeeToken, UpdateDelegation)
router.delete("/delegations/:id", VerifyEmployeeToken, RevokeDelegation)

// Probation review input
router.post("/probation/review", VerifyEmployeeToken, SubmitManagerProbationReview)

// Separation initiation
router.post("/separation/initiate", VerifyEmployeeToken, InitiateSeparation)

export default router
