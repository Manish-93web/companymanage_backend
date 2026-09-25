import mongoose from 'mongoose';
import { Team } from '../models/Team.model.js';
import { TeamTransferHistory } from '../models/TeamTransferHistory.model.js';
import { Employee } from '../models/Employee.model.js';
import { HumanResources } from '../models/HR.model.js';
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds } from '../utils/hierarchy.js';
import { resolveScopedOrgIds, guardOrgScope } from '../utils/orgScopeGuard.js';
import { logAction } from '../utils/logger.js';
import { activeProbationRowsForEmployees } from '../utils/probationResolver.js';
import { resolveMaskingContext, resolveMaskedFieldsForEmployee, maskResponseData } from '../utils/authUtils.js';
import { fillDeputedHostFields } from '../utils/deputationVisibility.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

const getAllowedOrgIDs = async (req) => {
    if (req.Role === 'Admin') return null;
    return [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md
};

const getActorRef = (req) => {
    if (req.Role === 'Admin') return { id: req.AdminId, type: 'Admin' };
    if (req.HRid) return { id: req.HRid, type: 'HumanResources' };
    return { id: req.EMid, type: 'Employee' };
};

const resolveActorName = async (id, type) => {
    try {
        if (!id) return '';
        if (type === 'Employee') {
            const e = await Employee.findById(id).select('firstname lastname').lean();
            return e ? `${e.firstname} ${e.lastname || ''}`.trim() : '';
        }
        const hr = await HumanResources.findById(id).select('firstname lastname').lean();
        return hr ? `${hr.firstname} ${hr.lastname || ''}`.trim() : '';
    } catch { return ''; }
};

const orgScopeFilter = async (req) => {
    const allowed = await getAllowedOrgIDs(req);
    return allowed ? { organizationID: { $in: allowed } } : {};
};

const writeHistory = async ({ employee, fromTeam, toTeam, action, reason, organizationID, req }) => {
    const actor = getActorRef(req);
    const actorName = await resolveActorName(actor.id, actor.type);
    await TeamTransferHistory.create({
        employee, fromTeam, toTeam, action, reason: reason || '', organizationID,
        changedBy: actor.id, changedByType: actor.type, changedByName: actorName,
    });
};

// ─── CREATE ──────────────────────────────────────────────────────────────────

/**
 * POST /api/v1/team
 * Body: { name, description, manager, teamLead, organizationID, parentTeam, color, icon, capacity, memberIDs[] }
 */
export const HandleCreateTeam = async (req, res) => {
    try {
        const { name, description, manager, teamLead, organizationID, parentTeam, color, icon, capacity, memberIDs = [] } = req.body;
        if (!name || !manager || !organizationID) {
            return res.status(400).json({ success: false, message: 'name, manager and organizationID are required' });
        }
        if (!(await guardOrgScope(req, res, organizationID))) return;

        // Validate manager exists
        const mgr = await Employee.findById(manager).select('_id firstname lastname organizationID');
        if (!mgr) return res.status(404).json({ success: false, message: 'Manager not found' });

        // Duplicate name check (case-insensitive) within org
        const dup = await Team.findOne({ organizationID, name: new RegExp(`^${name.trim()}$`, 'i'), isActive: true });
        if (dup) return res.status(400).json({ success: false, message: 'Team with this name already exists in the organization' });

        const actor = getActorRef(req);

        const team = await Team.create({
            name: name.trim(),
            description: description || '',
            manager,
            teamLead: teamLead || null,
            members: memberIDs,
            organizationID,
            parentTeam: parentTeam || null,
            color: color || '#3b82f6',
            icon: icon || '',
            capacity: capacity || null,
            createdBy: actor.id,
            createdByType: actor.type,
        });

        // Sync member.teamIDs and assign primaryTeamID if missing
        if (memberIDs.length) {
            await Employee.updateMany(
                { _id: { $in: memberIDs } },
                {
                    $addToSet: { teamIDs: team._id },
                    $set: { } // primaryTeamID set below per-employee only if missing
                }
            );
            await Employee.updateMany(
                { _id: { $in: memberIDs }, primaryTeamID: null },
                { $set: { primaryTeamID: team._id } }
            );
            // History
            await Promise.all(memberIDs.map(empId => writeHistory({
                employee: empId, fromTeam: null, toTeam: team._id,
                action: 'Assigned', reason: 'Team created', organizationID, req
            })));
        }

        logAction(req, 'CREATE', 'Team', team._id, 'Team', {}, team.toObject(), `Team "${team.name}" created`);
        return res.status(201).json({ success: true, message: 'Team created', data: team });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(400).json({ success: false, message: 'Team with this name already exists in the organization' });
        }
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── LIST (org-scoped) ───────────────────────────────────────────────────────

/**
 * GET /api/v1/team
 * Query: ?managerID=&parentTeam=&isActive=true&search=
 */
export const HandleGetTeams = async (req, res) => {
    try {
        const query = await orgScopeFilter(req);
        if (req.query.managerID) query.manager = req.query.managerID;
        if (req.query.parentTeam) query.parentTeam = req.query.parentTeam;
        if (req.query.isActive !== undefined) query.isActive = req.query.isActive === 'true';
        if (req.query.search) {
            // Escape regex metacharacters so user input can't inject a malicious pattern (ReDoS)
            const safeSearch = String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            query.name = { $regex: safeSearch, $options: 'i' };
        }

        const teams = await Team.find(query)
            .populate('manager', 'firstname lastname empCode email')
            .populate('teamLead', 'firstname lastname empCode email')
            .populate('organizationID', 'name')
            .populate('parentTeam', 'name')
            .sort({ createdAt: -1 })
            .lean();

        // attach memberCount
        const withCounts = teams.map(t => ({ ...t, memberCount: (t.members || []).length }));

        return res.status(200).json({ success: true, data: withCounts });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── My Teams (manager-scoped) ───────────────────────────────────────────────

/**
 * GET /api/v1/team/my-teams
 * Returns all active teams where current user is manager OR teamLead
 */
export const HandleGetMyTeams = async (req, res) => {
    try {
        const me = req.EMid;
        if (!me) return res.status(401).json({ success: false, message: 'Unauthorized' });

        // Fully populate members with the same rich fields the table needs
        // (mirrors Manager.controller HandleGetMyTeam select) so the frontend
        // does NOT need to intersect with /manager/get-my-team for non-direct-report
        // team members (e.g. matrix or cross-team employees).
        const teams = await Team.find({
            $or: [{ manager: me }, { teamLead: me }],
            isActive: true
        })
            .populate({
                path: 'manager',
                select: 'firstname lastname empCode email contactnumber designation organizationID',
                populate: { path: 'designation', select: 'name' },
            })
            .populate('teamLead', 'firstname lastname empCode email contactnumber')
            .populate('organizationID', 'name')
            .populate({
                path: 'members',
                // NOTE: `probationEndDate` is NOT an Employee field — probation is
                // derived from joining date + org policy, or held on the Probation
                // document. Selecting it here matched nothing; it is attached below
                // from the same merged rows the probation module uses.
                select: 'firstname lastname email empCode department designation contactnumber joiningDate resignationDate gender maritalStatus role status bankAccountNumber bankName panNumber uanNumber epfNumber esiNumber aadharNumber weeklyOffs organizationID costCenter lastlogin currentShiftID reportingManagerIDs matrixManagerIDs separationInitiated probationStatus probationManagerReview',
                populate: [
                    { path: 'department', select: 'name' },
                    { path: 'designation', select: 'name' },
                    { path: 'currentShiftID', select: 'shiftName startTime endTime' },
                    { path: 'organizationID', select: 'name _id' },
                    { path: 'reportingManagerIDs', select: 'firstname lastname empCode' },
                    { path: 'matrixManagerIDs', select: 'firstname lastname empCode' },
                ],
            })
            .sort({ name: 1 })
            .lean();
        await fillDeputedHostFields(teams.flatMap(t => t.members || []));

        // Tag each member with relationship to the current manager so the UI
        // can still show approval actions only for primaries (matches the
        // legacy /manager/get-my-team contract).
        // One probation lookup for every member across every team, so a team tab
        // offers the probation-review action on exactly the same terms the direct
        // reports list does.
        const allMemberIds = [...new Set(
            teams.flatMap(t => (t.members || []).map(m => String(m._id)))
        )];
        const probationRows = await activeProbationRowsForEmployees(allMemberIds);
        const probationByEmp = new Map(
            probationRows.map(r => [String(r.employee?._id || r.employee), r])
        );

        const meStr = me.toString();
        const withCounts = teams.map(t => {
            const members = (t.members || []).map(m => {
                const isPrimary = (m.reportingManagerIDs || []).some(r => (r?._id || r)?.toString() === meStr);
                const probation = probationByEmp.get(String(m._id)) || null;
                return {
                    ...m,
                    relationship: isPrimary ? 'primary' : 'matrix',
                    probationEndDate: probation ? (probation.extendedUntil || probation.probationEndDate) : null,
                    probationRecordStatus: probation?.status || null,
                };
            });
            return { ...t, members, memberCount: members.length };
        });

        // PII_SECURITY_HARDENING_PLAN.md Workstream A Phase 2 — every member here is someone
        // else (primary/matrix report, never "self"), so no per-row self-exemption is needed,
        // unlike Manager.controller.js's HandleGetMyTeam. ABAC (department/cost-center) still
        // masks PER MEMBER, not with one flat list for the whole response, since members of
        // different teams/departments can have different grants apply.
        const maskingContext = await resolveMaskingContext(req);
        const data = withCounts.map(t => ({
            ...t,
            members: (t.members || []).map(m =>
                maskResponseData(m, resolveMaskedFieldsForEmployee(maskingContext, m))
            ),
        }));
        return res.status(200).json({ success: true, data });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── GET BY ID (with members populated) ──────────────────────────────────────

export const HandleGetTeamById = async (req, res) => {
    try {
        const team = await Team.findById(req.params.id)
            .populate('manager', 'firstname lastname empCode email department designation')
            .populate('teamLead', 'firstname lastname empCode email')
            .populate('organizationID', 'name')
            .populate('parentTeam', 'name')
            .populate('members', 'firstname lastname empCode email department designation organizationID status')
            .lean();

        if (!team) return res.status(404).json({ success: false, message: 'Team not found' });
        return res.status(200).json({ success: true, data: team });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── UPDATE (metadata only — members via dedicated endpoints) ────────────────

export const HandleUpdateTeam = async (req, res) => {
    try {
        const allowedFields = ['name', 'description', 'manager', 'teamLead', 'parentTeam', 'color', 'icon', 'capacity'];
        const updates = {};
        for (const f of allowedFields) if (req.body[f] !== undefined) updates[f] = req.body[f];

        const actor = getActorRef(req);
        updates.updatedBy = actor.id;
        updates.updatedByType = actor.type;

        const before = await Team.findById(req.params.id).lean();
        if (!before) return res.status(404).json({ success: false, message: 'Team not found' });
        if (!(await guardOrgScope(req, res, before.organizationID))) return;

        // Name duplicate check if name changed
        if (updates.name && updates.name.trim().toLowerCase() !== before.name.toLowerCase()) {
            const dup = await Team.findOne({
                organizationID: before.organizationID,
                name: new RegExp(`^${updates.name.trim()}$`, 'i'),
                _id: { $ne: before._id },
                isActive: true
            });
            if (dup) return res.status(400).json({ success: false, message: 'Team with this name already exists in the organization' });
            updates.name = updates.name.trim();
        }

        const team = await Team.findByIdAndUpdate(req.params.id, updates, { new: true });
        logAction(req, 'UPDATE', 'Team', team._id, 'Team', before, team.toObject(), `Team "${team.name}" updated`);
        return res.status(200).json({ success: true, message: 'Team updated', data: team });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(400).json({ success: false, message: 'Team with this name already exists in the organization' });
        }
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── ARCHIVE (soft delete) ───────────────────────────────────────────────────

export const HandleArchiveTeam = async (req, res) => {
    try {
        const team = await Team.findById(req.params.id);
        if (!team) return res.status(404).json({ success: false, message: 'Team not found' });
        if (!(await guardOrgScope(req, res, team.organizationID))) return;
        if (!team.isActive) return res.status(400).json({ success: false, message: 'Team is already archived' });

        const actor = getActorRef(req);
        const before = team.toObject();

        team.isActive = false;
        team.archivedAt = new Date();
        team.archivedBy = actor.id;
        team.archivedByType = actor.type;
        await team.save();

        // Move members → unassigned (pull teamID, clear primary if matched)
        if ((team.members || []).length) {
            await Employee.updateMany(
                { _id: { $in: team.members } },
                { $pull: { teamIDs: team._id } }
            );
            await Employee.updateMany(
                { _id: { $in: team.members }, primaryTeamID: team._id },
                { $set: { primaryTeamID: null } }
            );
            await Promise.all(team.members.map(empId => writeHistory({
                employee: empId, fromTeam: team._id, toTeam: null,
                action: 'Removed', reason: 'Team archived', organizationID: team.organizationID, req
            })));
        }

        logAction(req, 'ARCHIVE', 'Team', team._id, 'Team', before, team.toObject(), `Team "${team.name}" archived`);
        return res.status(200).json({ success: true, message: 'Team archived', data: team });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── HARD DELETE (admin only — controller doesn't enforce; route does) ───────

export const HandleDeleteTeam = async (req, res) => {
    try {
        const team = await Team.findById(req.params.id);
        if (!team) return res.status(404).json({ success: false, message: 'Team not found' });
        if (!(await guardOrgScope(req, res, team.organizationID))) return;

        // Clean up employee references
        if ((team.members || []).length) {
            await Employee.updateMany(
                { _id: { $in: team.members } },
                { $pull: { teamIDs: team._id } }
            );
            await Employee.updateMany(
                { _id: { $in: team.members }, primaryTeamID: team._id },
                { $set: { primaryTeamID: null } }
            );
        }

        await Team.findByIdAndDelete(team._id);
        logAction(req, 'DELETE', 'Team', team._id, 'Team', team.toObject(), {}, `Team "${team.name}" deleted`);
        return res.status(200).json({ success: true, message: 'Team deleted' });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── ASSIGN SINGLE MEMBER ────────────────────────────────────────────────────

/**
 * POST /api/v1/team/:id/members
 * Body: { employeeID, asPrimary? }
 */
export const HandleAssignMember = async (req, res) => {
    try {
        const { employeeID, asPrimary = false } = req.body;
        if (!employeeID) return res.status(400).json({ success: false, message: 'employeeID is required' });

        const team = await Team.findById(req.params.id);
        if (!team) return res.status(404).json({ success: false, message: 'Team not found' });
        if (!(await guardOrgScope(req, res, team.organizationID))) return;

        const employee = await Employee.findById(employeeID);
        if (!employee) return res.status(404).json({ success: false, message: 'Employee not found' });

        // Capacity check
        if (team.capacity && team.members.length >= team.capacity && !team.members.some(m => m.toString() === employeeID)) {
            return res.status(400).json({ success: false, message: 'Team is at full capacity' });
        }

        const wasMember = team.members.some(m => m.toString() === employeeID);
        if (!wasMember) team.members.push(employeeID);
        await team.save();

        // Update employee
        const empUpdate = { $addToSet: { teamIDs: team._id } };
        if (asPrimary || !employee.primaryTeamID) empUpdate.$set = { primaryTeamID: team._id };
        await Employee.findByIdAndUpdate(employeeID, empUpdate);

        if (!wasMember) {
            await writeHistory({
                employee: employeeID, fromTeam: null, toTeam: team._id,
                action: 'Assigned', reason: req.body.reason, organizationID: team.organizationID, req
            });
        }

        return res.status(200).json({ success: true, message: 'Member assigned', data: { teamID: team._id, employeeID } });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── BULK ASSIGN MEMBERS ─────────────────────────────────────────────────────

/**
 * POST /api/v1/team/:id/members/bulk
 * Body: { employeeIDs: [], setPrimaryIfMissing?: true }
 */
export const HandleBulkAssignMembers = async (req, res) => {
    try {
        const { employeeIDs = [], setPrimaryIfMissing = true, reason } = req.body;
        if (!Array.isArray(employeeIDs) || !employeeIDs.length) {
            return res.status(400).json({ success: false, message: 'employeeIDs array is required' });
        }

        const team = await Team.findById(req.params.id);
        if (!team) return res.status(404).json({ success: false, message: 'Team not found' });
        if (!(await guardOrgScope(req, res, team.organizationID))) return;

        // Capacity check
        const existingSet = new Set(team.members.map(m => m.toString()));
        const newOnes = employeeIDs.filter(id => !existingSet.has(id.toString()));
        if (team.capacity && team.members.length + newOnes.length > team.capacity) {
            return res.status(400).json({ success: false, message: `Capacity exceeded (max ${team.capacity})` });
        }

        // Update team
        await Team.findByIdAndUpdate(team._id, { $addToSet: { members: { $each: employeeIDs } } });

        // Update employees
        await Employee.updateMany(
            { _id: { $in: employeeIDs } },
            { $addToSet: { teamIDs: team._id } }
        );
        if (setPrimaryIfMissing) {
            await Employee.updateMany(
                { _id: { $in: employeeIDs }, primaryTeamID: null },
                { $set: { primaryTeamID: team._id } }
            );
        }

        // History (only for newly added)
        await Promise.all(newOnes.map(empId => writeHistory({
            employee: empId, fromTeam: null, toTeam: team._id,
            action: 'BulkAssigned', reason, organizationID: team.organizationID, req
        })));

        return res.status(200).json({ success: true, message: `${newOnes.length} new members assigned, ${employeeIDs.length - newOnes.length} already present`, data: { teamID: team._id, addedCount: newOnes.length } });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── REMOVE MEMBER ───────────────────────────────────────────────────────────

/**
 * DELETE /api/v1/team/:id/members/:empId
 */
export const HandleRemoveMember = async (req, res) => {
    try {
        const { id: teamID, empId: employeeID } = req.params;
        const team = await Team.findById(teamID);
        if (!team) return res.status(404).json({ success: false, message: 'Team not found' });
        if (!(await guardOrgScope(req, res, team.organizationID))) return;

        const wasMember = team.members.some(m => m.toString() === employeeID);
        if (!wasMember) return res.status(400).json({ success: false, message: 'Employee is not a member of this team' });

        await Team.findByIdAndUpdate(teamID, { $pull: { members: employeeID } });
        await Employee.findByIdAndUpdate(employeeID, { $pull: { teamIDs: teamID } });
        await Employee.updateOne(
            { _id: employeeID, primaryTeamID: teamID },
            { $set: { primaryTeamID: null } }
        );

        await writeHistory({
            employee: employeeID, fromTeam: teamID, toTeam: null,
            action: 'Removed', reason: req.body?.reason, organizationID: team.organizationID, req
        });

        return res.status(200).json({ success: true, message: 'Member removed' });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── MOVE MEMBERS BETWEEN TEAMS ──────────────────────────────────────────────

/**
 * POST /api/v1/team/move-members
 * Body: { fromTeamID, toTeamID, employeeIDs[], reason }
 */
export const HandleMoveMembers = async (req, res) => {
    try {
        const { fromTeamID, toTeamID, employeeIDs = [], reason } = req.body;
        if (!fromTeamID || !toTeamID || !employeeIDs.length) {
            return res.status(400).json({ success: false, message: 'fromTeamID, toTeamID, employeeIDs are required' });
        }
        if (fromTeamID === toTeamID) {
            return res.status(400).json({ success: false, message: 'Source and destination team cannot be the same' });
        }

        const [fromTeam, toTeam] = await Promise.all([
            Team.findById(fromTeamID),
            Team.findById(toTeamID)
        ]);
        if (!fromTeam || !toTeam) return res.status(404).json({ success: false, message: 'Team(s) not found' });
        if (!(await guardOrgScope(req, res, fromTeam.organizationID))) return;
        if (!(await guardOrgScope(req, res, toTeam.organizationID))) return;

        // Capacity check on destination
        const existingSet = new Set(toTeam.members.map(m => m.toString()));
        const newOnes = employeeIDs.filter(id => !existingSet.has(id.toString()));
        if (toTeam.capacity && toTeam.members.length + newOnes.length > toTeam.capacity) {
            return res.status(400).json({ success: false, message: `Destination capacity exceeded (max ${toTeam.capacity})` });
        }

        // Pull from source, push to destination
        await Team.findByIdAndUpdate(fromTeamID, { $pull: { members: { $in: employeeIDs } } });
        await Team.findByIdAndUpdate(toTeamID, { $addToSet: { members: { $each: employeeIDs } } });

        // Update employees: swap teamIDs entry, swap primaryTeamID if it was fromTeam
        await Employee.updateMany(
            { _id: { $in: employeeIDs } },
            { $pull: { teamIDs: fromTeamID } }
        );
        await Employee.updateMany(
            { _id: { $in: employeeIDs } },
            { $addToSet: { teamIDs: toTeamID } }
        );
        await Employee.updateMany(
            { _id: { $in: employeeIDs }, primaryTeamID: fromTeamID },
            { $set: { primaryTeamID: toTeamID } }
        );

        await Promise.all(employeeIDs.map(empId => writeHistory({
            employee: empId, fromTeam: fromTeamID, toTeam: toTeamID,
            action: 'BulkMoved', reason, organizationID: toTeam.organizationID, req
        })));

        return res.status(200).json({ success: true, message: `${employeeIDs.length} member(s) moved`, data: { fromTeamID, toTeamID, count: employeeIDs.length } });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── TRANSFER ENTIRE TEAM (change manager) ───────────────────────────────────

/**
 * POST /api/v1/team/:id/transfer
 * Body: { newManagerID, reason }
 */
export const HandleTransferTeam = async (req, res) => {
    try {
        const { newManagerID, reason } = req.body;
        if (!newManagerID) return res.status(400).json({ success: false, message: 'newManagerID is required' });

        const team = await Team.findById(req.params.id);
        if (!team) return res.status(404).json({ success: false, message: 'Team not found' });
        if (!(await guardOrgScope(req, res, team.organizationID))) return;
        if (team.manager.toString() === newManagerID) {
            return res.status(400).json({ success: false, message: 'New manager is same as current manager' });
        }

        const newMgr = await Employee.findById(newManagerID).select('_id firstname lastname');
        if (!newMgr) return res.status(404).json({ success: false, message: 'New manager not found' });

        const before = team.toObject();
        const oldManagerID = team.manager;
        team.manager = newManagerID;
        const actor = getActorRef(req);
        team.updatedBy = actor.id;
        team.updatedByType = actor.type;
        await team.save();

        // History for all members
        await Promise.all((team.members || []).map(empId => writeHistory({
            employee: empId, fromTeam: team._id, toTeam: team._id,
            action: 'TeamTransfer', reason: reason || `Manager changed: ${oldManagerID} → ${newManagerID}`,
            organizationID: team.organizationID, req
        })));

        logAction(req, 'TRANSFER', 'Team', team._id, 'Team', before, team.toObject(), `Team "${team.name}" manager transferred`);
        return res.status(200).json({ success: true, message: 'Team transferred', data: team });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── HISTORY ─────────────────────────────────────────────────────────────────

/**
 * GET /api/v1/team/:id/history
 */
export const HandleGetTeamHistory = async (req, res) => {
    try {
        const records = await TeamTransferHistory.find({
            $or: [{ fromTeam: req.params.id }, { toTeam: req.params.id }]
        })
            .populate('employee', 'firstname lastname empCode')
            .populate('fromTeam', 'name')
            .populate('toTeam', 'name')
            .sort({ createdAt: -1 })
            .lean();
        return res.status(200).json({ success: true, data: records });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── EXCEL IMPORT (All-or-None: validate everything first, then commit) ──────

/**
 * POST /api/v1/team/import-excel
 * Body: { organizationID, managerID, rows: [{ rowNumber?, employeeID?, employeeEmail?, employeeCode?, teamName }], dryRun? }
 *
 * Each row identifies an employee by ONE of: employeeID | employeeEmail | employeeCode.
 *
 * All-or-None policy:
 *   - Phase 1: validate every row (no DB writes). Collect all errors with row numbers.
 *   - Phase 2: only if ZERO errors, commit creation + assignment in one pass.
 *
 * If `dryRun: true`, runs Phase 1 only and returns the validation report so the
 * frontend can preview before committing.
 */
const MAX_IMPORT_ROWS = 1000;

export const HandleImportTeamsFromExcel = async (req, res) => {
    try {
        const { organizationID, managerID, rows = [], dryRun = false } = req.body;

        // ─── Top-level validation ───────────────────────────────────────────
        if (!organizationID || !managerID || !Array.isArray(rows) || !rows.length) {
            return res.status(400).json({
                success: false,
                message: 'organizationID, managerID and non-empty rows are required',
            });
        }
        if (!mongoose.Types.ObjectId.isValid(organizationID) || !mongoose.Types.ObjectId.isValid(managerID)) {
            return res.status(400).json({ success: false, message: 'Invalid organizationID or managerID' });
        }
        if (!(await guardOrgScope(req, res, organizationID))) return;
        // DoS safety: cap row count per request
        if (rows.length > MAX_IMPORT_ROWS) {
            return res.status(400).json({
                success: false,
                message: `Too many rows in one upload (${rows.length}). Split into chunks of ≤ ${MAX_IMPORT_ROWS}.`,
            });
        }

        const [manager, descendantOrgIds, ancestorOrgIds] = await Promise.all([
            Employee.findById(managerID).select('_id firstname lastname organizationID status').lean(),
            fetchDescendantOrganizationIds(organizationID),
            fetchAncestorOrganizationIds(organizationID),
        ]);
        if (!manager) {
            return res.status(404).json({ success: false, message: 'Manager not found' });
        }
        if (manager.status !== 'Active') {
            return res.status(400).json({ success: false, message: `Manager "${manager.firstname} ${manager.lastname || ''}" is not Active` });
        }

        const allowedOrgIds = new Set([organizationID.toString(), ...descendantOrgIds.map(String)]);
        // Manager scope: manager must live in target org, its descendants, or its ancestors
        // (mirrors GET_ELIGIBLE_MANAGERS scope; defense-in-depth in case caller bypasses the picker)
        const managerScopeIds = new Set([
            organizationID.toString(),
            ...descendantOrgIds.map(String),
            ...ancestorOrgIds.map(String),
        ]);
        if (!managerScopeIds.has(manager.organizationID?.toString())) {
            return res.status(400).json({
                success: false,
                message: `Manager "${manager.firstname} ${manager.lastname || ''}" is not in the selected org's hierarchy scope`,
            });
        }

        // ─── Phase 1: load all referenced data in bulk ──────────────────────
        // Identifiers (priority): employeeID > employeeEmail > contactNumber.
        // empCode is intentionally NOT supported because it is not guaranteed unique
        // across orgs/over time. Active employees have a partial-unique index on
        // `contactnumber`, so phone number is a safe match key.
        const trimmedRows = rows.map((r, i) => ({
            rowNumber: r.rowNumber || (i + 2), // assume header row + 1-based
            employeeID: r.employeeID ? String(r.employeeID).trim() : null,
            employeeEmail: r.employeeEmail ? String(r.employeeEmail).trim().toLowerCase() : null,
            contactNumber: r.contactNumber ? String(r.contactNumber).trim() : null,
            teamName: r.teamName ? String(r.teamName).trim() : '',
        }));

        const empIDs = trimmedRows.filter(r => r.employeeID && mongoose.Types.ObjectId.isValid(r.employeeID)).map(r => r.employeeID);
        const empEmails = trimmedRows.filter(r => r.employeeEmail).map(r => r.employeeEmail);
        const empContactNumbers = trimmedRows.filter(r => r.contactNumber).map(r => r.contactNumber);

        const employees = await Employee.find({
            $or: [
                ...(empIDs.length ? [{ _id: { $in: empIDs } }] : []),
                ...(empEmails.length ? [{ email: { $in: empEmails } }] : []),
                ...(empContactNumbers.length ? [{ contactnumber: { $in: empContactNumbers } }] : []),
            ],
        }).select('_id firstname lastname email contactnumber status organizationID').lean();

        const empById = new Map(employees.map(e => [e._id.toString(), e]));
        const empByEmail = new Map(employees.filter(e => e.email).map(e => [e.email.toLowerCase(), e]));
        const empByContact = new Map(employees.filter(e => e.contactnumber).map(e => [e.contactnumber, e]));

        // Pre-load teams in this org regardless of manager or status — so we can detect:
        //   (a) reusable teams under THIS manager (active)
        //   (b) name conflicts with teams owned by OTHER managers (same org)
        //   (c) name conflicts with ARCHIVED teams (unique index ignores isActive)
        const orgTeams = await Team.find({ organizationID }).lean();
        const teamByName = new Map();          // active + same manager → reusable
        const conflictByName = new Map();      // any other team with same name → blocker
        for (const t of orgTeams) {
            const key = t.name.trim().toLowerCase();
            if (t.isActive && t.manager?.toString() === managerID.toString()) {
                teamByName.set(key, t);
            } else {
                conflictByName.set(key, t);
            }
        }

        // ─── Phase 1: validate every row ────────────────────────────────────
        const errors = [];           // [{ rowNumber, reason }]
        const resolvedRows = [];     // [{ rowNumber, employee, teamName, teamNameKey }]
        const dupGuard = new Set();  // detect duplicate emp+team pairs

        for (const r of trimmedRows) {
            const errs = [];

            // ── Resolve employee (priority: ID > email > contactNumber)
            let emp = null;
            if (r.employeeID) {
                if (!mongoose.Types.ObjectId.isValid(r.employeeID)) errs.push('Invalid employeeID format');
                else emp = empById.get(r.employeeID) || null;
                if (r.employeeID && !emp) errs.push(`Employee with ID ${r.employeeID} not found`);
            } else if (r.employeeEmail) {
                emp = empByEmail.get(r.employeeEmail) || null;
                if (!emp) errs.push(`Employee with email "${r.employeeEmail}" not found`);
            } else if (r.contactNumber) {
                emp = empByContact.get(r.contactNumber) || null;
                if (!emp) errs.push(`Employee with phone "${r.contactNumber}" not found`);
            } else {
                errs.push('Row needs one of: employeeID, employeeEmail, or contactNumber');
            }

            // ── Validate employee
            if (emp) {
                if (emp.status !== 'Active') errs.push(`Employee "${emp.firstname} ${emp.lastname || ''}" is not Active (status: ${emp.status})`);
                if (!allowedOrgIds.has(emp.organizationID?.toString())) {
                    errs.push(`Employee "${emp.firstname} ${emp.lastname || ''}" is outside the selected org tree`);
                }
                if (emp._id.toString() === managerID.toString()) {
                    errs.push(`Cannot add the team manager as a member of their own team`);
                }
            }

            // ── Validate team name (uses schema's maxlength as source of truth)
            const nameMax = Team.schema.path('name').options.maxlength;
            if (!r.teamName) errs.push('teamName is required');
            else if (nameMax && r.teamName.length > nameMax) errs.push(`teamName too long (max ${nameMax} chars)`);
            else {
                // Block if name collides with a team owned by ANOTHER manager OR an archived team
                // (unique index on (organizationID, name) would error mid-commit otherwise)
                const conflict = conflictByName.get(r.teamName.toLowerCase());
                if (conflict) {
                    if (!conflict.isActive) {
                        errs.push(`Team name "${r.teamName}" is taken by an archived team in this org — pick a different name or unarchive it`);
                    } else {
                        errs.push(`Team name "${r.teamName}" already exists under a different manager in this org`);
                    }
                }
            }

            // ── Duplicate row check (same employee → same team twice in the file)
            if (emp && r.teamName) {
                const key = `${emp._id.toString()}::${r.teamName.toLowerCase()}`;
                if (dupGuard.has(key)) errs.push(`Duplicate row: ${emp.firstname} already listed for "${r.teamName}"`);
                dupGuard.add(key);
            }

            if (errs.length) {
                errors.push({ rowNumber: r.rowNumber, reason: errs.join('; ') });
            } else {
                resolvedRows.push({
                    rowNumber: r.rowNumber,
                    employee: emp,
                    teamName: r.teamName,
                    teamNameKey: r.teamName.toLowerCase(),
                });
            }
        }

        // ── Capacity check across the resolved set (per team)
        if (errors.length === 0) {
            const byTeam = new Map();   // teamNameKey -> [employeeID]
            for (const r of resolvedRows) {
                if (!byTeam.has(r.teamNameKey)) byTeam.set(r.teamNameKey, []);
                byTeam.get(r.teamNameKey).push(r.employee._id.toString());
            }
            for (const [key, newEmps] of byTeam) {
                const existing = teamByName.get(key);
                if (existing?.capacity) {
                    const existingMembers = new Set((existing.members || []).map(m => m.toString()));
                    const incoming = newEmps.filter(id => !existingMembers.has(id));
                    if (existing.members.length + incoming.length > existing.capacity) {
                        errors.push({
                            rowNumber: null,
                            reason: `Team "${existing.name}" capacity exceeded: ${existing.members.length} existing + ${incoming.length} new > ${existing.capacity} cap`,
                        });
                    }
                }
            }
        }

        // ── Compute summary buckets (also used by dry-run response) ─────────
        // Group resolved rows by team to detect existing-member no-ops
        const byTeamKey = new Map();
        for (const r of resolvedRows) {
            if (!byTeamKey.has(r.teamNameKey)) byTeamKey.set(r.teamNameKey, { name: r.teamName, emps: [] });
            byTeamKey.get(r.teamNameKey).emps.push(r.employee);
        }

        const alreadyMembers = [];   // [{ rowNumber, employeeName, teamName }] — already in target team
        for (const r of resolvedRows) {
            const existing = teamByName.get(r.teamNameKey);
            if (existing) {
                const existingSet = new Set((existing.members || []).map(m => m.toString()));
                if (existingSet.has(r.employee._id.toString())) {
                    alreadyMembers.push({
                        rowNumber: r.rowNumber,
                        employeeName: `${r.employee.firstname || ''} ${r.employee.lastname || ''}`.trim(),
                        teamName: r.teamName,
                    });
                }
            }
        }

        const teamsToCreate = [...new Set(
            resolvedRows.filter(r => !teamByName.has(r.teamNameKey)).map(r => r.teamName)
        )];
        const teamsToReuse = [...new Set(
            resolvedRows.filter(r => teamByName.has(r.teamNameKey)).map(r => r.teamName)
        )];

        // ─── If errors OR dryRun → bail without writes ──────────────────────
        if (errors.length || dryRun) {
            return res.status(errors.length ? 422 : 200).json({
                success: errors.length === 0,
                message: errors.length
                    ? `Validation failed: ${errors.length} issue(s) found. Fix all rows and re-upload.`
                    : `Dry-run passed: ${resolvedRows.length} rows ready to import.`,
                data: {
                    errors,
                    validCount: resolvedRows.length,
                    totalCount: trimmedRows.length,
                    teamsToCreate,
                    teamsToReuse,
                    alreadyMembers,
                    netNewAssignments: resolvedRows.length - alreadyMembers.length,
                },
            });
        }

        // ─── Phase 2: commit with manual rollback on failure ────────────────
        // DigitalBrandAI Mongo connection is not guaranteed to be a replica set, so we
        // can't use a transaction. Instead we track every mutation and undo
        // them if anything throws — preserving All-or-None semantics.
        const actor = getActorRef(req);
        const created = [];                 // teams we created (rollback target)
        const memberAdditions = [];         // [{ teamID, employeeIDs[] }] (rollback target)
        const primaryAssignments = [];      // employees we set primaryTeamID on (rollback target)
        const assignedFlat = [];

        try {
            for (const [key, group] of byTeamKey) {
                let team = teamByName.get(key);
                if (!team) {
                    // Race-safety: another caller may have created same-name team between
                    // Phase 1 and here. Catch dup-key, look it up, and reuse it.
                    try {
                        team = await Team.create({
                            name: group.name,
                            manager: managerID,
                            organizationID,
                            members: [],
                            createdBy: actor.id,
                            createdByType: actor.type,
                        });
                        created.push({ id: team._id, name: team.name });
                    } catch (createErr) {
                        if (createErr.code === 11000) {
                            // duplicate key — re-fetch
                            const existed = await Team.findOne({ organizationID, name: group.name });
                            if (!existed) throw createErr;
                            if (existed.manager?.toString() !== managerID.toString() || !existed.isActive) {
                                throw new Error(`Race: team "${group.name}" was just created by another user under a different manager or in archived state`);
                            }
                            team = existed.toObject();
                        } else { throw createErr; }
                    }
                    teamByName.set(key, team);
                }

                const existingMemberSet = new Set((team.members || []).map(m => m.toString()));
                const newEmpIDs = group.emps
                    .map(e => e._id)
                    .filter(id => !existingMemberSet.has(id.toString()));

                if (newEmpIDs.length) {
                    await Team.findByIdAndUpdate(team._id, { $addToSet: { members: { $each: newEmpIDs } } });
                    memberAdditions.push({ teamID: team._id, employeeIDs: newEmpIDs });

                    await Employee.updateMany(
                        { _id: { $in: newEmpIDs } },
                        { $addToSet: { teamIDs: team._id } }
                    );

                    // Track which employees actually get their primaryTeamID set so we can revert
                    const needPrimary = await Employee.find({
                        _id: { $in: newEmpIDs }, primaryTeamID: null,
                    }).select('_id').lean();
                    if (needPrimary.length) {
                        await Employee.updateMany(
                            { _id: { $in: needPrimary.map(e => e._id) } },
                            { $set: { primaryTeamID: team._id } }
                        );
                        primaryAssignments.push({ teamID: team._id, employeeIDs: needPrimary.map(e => e._id) });
                    }

                    await Promise.all(newEmpIDs.map(empId => writeHistory({
                        employee: empId, fromTeam: null, toTeam: team._id,
                        action: 'BulkAssigned', reason: 'Excel import',
                        organizationID, req,
                    })));
                    assignedFlat.push(...newEmpIDs.map(id => ({ employeeID: id, teamID: team._id })));
                }
            }
        } catch (commitErr) {
            // ── ROLLBACK ────────────────────────────────────────────────────
            // Undo every mutation we made so the import is truly all-or-none.
            try {
                for (const { teamID, employeeIDs } of primaryAssignments) {
                    await Employee.updateMany(
                        { _id: { $in: employeeIDs }, primaryTeamID: teamID },
                        { $set: { primaryTeamID: null } }
                    );
                }
                for (const { teamID, employeeIDs } of memberAdditions) {
                    await Team.findByIdAndUpdate(teamID, { $pull: { members: { $in: employeeIDs } } });
                    await Employee.updateMany(
                        { _id: { $in: employeeIDs } },
                        { $pull: { teamIDs: teamID } }
                    );
                }
                if (created.length) {
                    await Team.deleteMany({ _id: { $in: created.map(c => c.id) } });
                }
                // History rows from this run reference toTeam IDs we just deleted; clean those too
                if (created.length) {
                    await TeamTransferHistory.deleteMany({
                        toTeam: { $in: created.map(c => c.id) },
                        action: 'BulkAssigned',
                        reason: 'Excel import',
                    });
                }
            } catch (rollbackErr) {
                // Rollback failed — flag prominently in response
                return res.status(500).json({
                    success: false,
                    message: 'Import failed AND rollback failed — manual cleanup required',
                    error: commitErr.message,
                    rollbackError: rollbackErr.message,
                });
            }
            return res.status(409).json({
                success: false,
                message: `Import failed mid-commit and was rolled back: ${commitErr.message}`,
            });
        }

        return res.status(200).json({
            success: true,
            message: `Import committed: ${created.length} team(s) created, ${assignedFlat.length} new assignment(s)${alreadyMembers.length ? `, ${alreadyMembers.length} already-member row(s) skipped` : ''}`,
            data: {
                created,
                assigned: assignedFlat,
                alreadyMembers,
                totalProcessed: resolvedRows.length,
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
