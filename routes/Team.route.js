import express from 'express';
import {
    HandleCreateTeam,
    HandleGetTeams,
    HandleGetMyTeams,
    HandleGetTeamById,
    HandleUpdateTeam,
    HandleArchiveTeam,
    HandleDeleteTeam,
    HandleAssignMember,
    HandleBulkAssignMembers,
    HandleRemoveMember,
    HandleMoveMembers,
    HandleTransferTeam,
    HandleGetTeamHistory,
    HandleImportTeamsFromExcel,
} from '../controllers/Team.controller.js';
import {
    VerifyHRorAdminToken,
    VerifyEmployeeToken,
} from '../middlewares/Auth.middleware.js';
import { authorize, authorizeOrRole } from '../middlewares/authorizePermission.js';

const router = express.Router();

// ── Manager self-service ─────────────────────────────────────────────────────
// Current logged-in employee gets their own teams (manager or team-lead)
router.get('/my-teams', VerifyEmployeeToken, HandleGetMyTeams);

// ── HR / Admin management ─────────────────────────────────────────────────────

router.get('/',
    VerifyHRorAdminToken,
    authorize('TEAM_VIEW'),
    HandleGetTeams
);

router.post('/',
    VerifyHRorAdminToken,
    authorize('TEAM_CREATE'),
    HandleCreateTeam
);

// Bulk operations must come BEFORE /:id routes to avoid being shadowed
router.post('/move-members',
    VerifyHRorAdminToken,
    authorize('TEAM_ASSIGN'),
    HandleMoveMembers
);

router.post('/import-excel',
    VerifyHRorAdminToken,
    authorize('TEAM_IMPORT'),
    HandleImportTeamsFromExcel
);

router.get('/:id',
    VerifyHRorAdminToken,
    authorize('TEAM_VIEW'),
    HandleGetTeamById
);

router.put('/:id',
    VerifyHRorAdminToken,
    authorize('TEAM_EDIT'),
    HandleUpdateTeam
);

router.patch('/:id/archive',
    VerifyHRorAdminToken,
    authorize('TEAM_EDIT'),
    HandleArchiveTeam
);

// Permission-based (was hardcoded HR-Admin/Admin): HR-Admin/Admin keep access by role,
// and anyone explicitly holding TEAM_DELETE can delete too.
router.delete('/:id',
    VerifyHRorAdminToken,
    authorizeOrRole('TEAM_DELETE', 'HR-Admin', 'Admin'),
    HandleDeleteTeam
);

router.post('/:id/transfer',
    VerifyHRorAdminToken,
    authorize('TEAM_EDIT'),
    HandleTransferTeam
);

router.get('/:id/history',
    VerifyHRorAdminToken,
    authorize('TEAM_VIEW'),
    HandleGetTeamHistory
);

// ── Member assignment ────────────────────────────────────────────────────────

router.post('/:id/members',
    VerifyHRorAdminToken,
    authorize('TEAM_ASSIGN'),
    HandleAssignMember
);

router.post('/:id/members/bulk',
    VerifyHRorAdminToken,
    authorize('TEAM_ASSIGN'),
    HandleBulkAssignMembers
);

router.delete('/:id/members/:empId',
    VerifyHRorAdminToken,
    authorize('TEAM_ASSIGN'),
    HandleRemoveMember
);

export default router;
