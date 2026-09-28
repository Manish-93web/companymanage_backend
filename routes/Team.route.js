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
// allowHRLegacyFallback:false on every route below — a zero-PermissionAssignment HR account
// (the default state for every freshly-created HR login) must NOT be waved through onto team
// creation/editing/deletion/member-assignment org-wide — see round-7 audit finding.

router.get('/',
    VerifyHRorAdminToken,
    authorize('TEAM_VIEW', { allowHRLegacyFallback: false }),
    HandleGetTeams
);

router.post('/',
    VerifyHRorAdminToken,
    authorize('TEAM_CREATE', { allowHRLegacyFallback: false }),
    HandleCreateTeam
);

// Bulk operations must come BEFORE /:id routes to avoid being shadowed
router.post('/move-members',
    VerifyHRorAdminToken,
    authorize('TEAM_ASSIGN', { allowHRLegacyFallback: false }),
    HandleMoveMembers
);

router.post('/import-excel',
    VerifyHRorAdminToken,
    authorize('TEAM_IMPORT', { allowHRLegacyFallback: false }),
    HandleImportTeamsFromExcel
);

router.get('/:id',
    VerifyHRorAdminToken,
    authorize('TEAM_VIEW', { allowHRLegacyFallback: false }),
    HandleGetTeamById
);

router.put('/:id',
    VerifyHRorAdminToken,
    authorize('TEAM_EDIT', { allowHRLegacyFallback: false }),
    HandleUpdateTeam
);

router.patch('/:id/archive',
    VerifyHRorAdminToken,
    authorize('TEAM_EDIT', { allowHRLegacyFallback: false }),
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
    authorize('TEAM_EDIT', { allowHRLegacyFallback: false }),
    HandleTransferTeam
);

router.get('/:id/history',
    VerifyHRorAdminToken,
    authorize('TEAM_VIEW', { allowHRLegacyFallback: false }),
    HandleGetTeamHistory
);

// ── Member assignment ────────────────────────────────────────────────────────

router.post('/:id/members',
    VerifyHRorAdminToken,
    authorize('TEAM_ASSIGN', { allowHRLegacyFallback: false }),
    HandleAssignMember
);

router.post('/:id/members/bulk',
    VerifyHRorAdminToken,
    authorize('TEAM_ASSIGN', { allowHRLegacyFallback: false }),
    HandleBulkAssignMembers
);

router.delete('/:id/members/:empId',
    VerifyHRorAdminToken,
    authorize('TEAM_ASSIGN', { allowHRLegacyFallback: false }),
    HandleRemoveMember
);

export default router;
