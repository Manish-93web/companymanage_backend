import { ApprovalDelegation } from '../models/ApprovalDelegation.model.js';
import { Employee } from '../models/Employee.model.js';

export const CreateDelegation = async (req, res) => {
    try {
        const delegatorID = req.EMid;
        const { delegateeID, delegationTypes, startDate, endDate, reason } = req.body;

        if (!delegateeID || !startDate || !endDate) {
            return res.status(400).json({ success: false, message: 'delegateeID, startDate, and endDate are required' });
        }
        if (delegatorID.toString() === delegateeID.toString()) {
            return res.status(400).json({ success: false, message: 'Delegator and delegatee cannot be the same person' });
        }
        if (new Date(startDate) > new Date(endDate)) {
            return res.status(400).json({ success: false, message: 'startDate must be before endDate' });
        }

        const delegator = await Employee.findById(delegatorID).select('organizationID').lean();
        const delegatee = await Employee.findById(delegateeID).select('_id').lean();
        if (!delegatee) return res.status(404).json({ success: false, message: 'Delegatee employee not found' });

        const inTeam = await Employee.findOne({
            _id: delegateeID,
            $or: [{ reportingManagerIDs: delegatorID }, { matrixManagerIDs: delegatorID }]
        }).lean();
        if (!inTeam) {
            return res.status(403).json({ success: false, message: 'You can only delegate to members of your team.' });
        }

        const delegation = await ApprovalDelegation.create({
            delegatorID,
            delegateeID,
            delegationTypes: delegationTypes || ['ALL'],
            startDate,
            endDate,
            reason: reason || '',
            organizationID: delegator?.organizationID
        });

        return res.status(201).json({ success: true, data: delegation });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

export const GetMyDelegations = async (req, res) => {
    try {
        const userID = req.EMid;
        const delegations = await ApprovalDelegation.find({
            $or: [{ delegatorID: userID }, { delegateeID: userID }]
        })
            .populate('delegatorID', 'firstname lastname empCode email')
            .populate('delegateeID', 'firstname lastname empCode email')
            .sort({ createdAt: -1 })
            .lean();

        return res.status(200).json({ success: true, data: delegations });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

export const UpdateDelegation = async (req, res) => {
    try {
        const { id } = req.params;
        const userID = req.EMid;

        const delegation = await ApprovalDelegation.findById(id);
        if (!delegation) return res.status(404).json({ success: false, message: 'Delegation not found' });
        if (delegation.delegatorID.toString() !== userID.toString()) {
            return res.status(403).json({ success: false, message: 'Only the delegator can update this delegation' });
        }

        const allowed = ['delegateeID', 'delegationTypes', 'startDate', 'endDate', 'reason', 'isActive'];
        allowed.forEach(f => { if (req.body[f] !== undefined) delegation[f] = req.body[f]; });

        // Re-validate team membership when delegateeID is being changed
        if (req.body.delegateeID !== undefined) {
            const delegatorID = delegation.delegatorID;
            if (delegation.delegateeID.toString() === delegatorID.toString()) {
                return res.status(400).json({ success: false, message: 'Delegator and delegatee cannot be the same person' });
            }
            const inTeam = await Employee.findOne({
                _id: delegation.delegateeID,
                $or: [{ reportingManagerIDs: delegatorID }, { matrixManagerIDs: delegatorID }]
            }).lean();
            if (!inTeam) return res.status(403).json({ success: false, message: 'Updated delegatee must be a member of your team.' });
        }

        await delegation.save();
        return res.status(200).json({ success: true, data: delegation });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

export const RevokeDelegation = async (req, res) => {
    try {
        const { id } = req.params;
        const userID = req.EMid;

        const delegation = await ApprovalDelegation.findById(id);
        if (!delegation) return res.status(404).json({ success: false, message: 'Delegation not found' });
        if (delegation.delegatorID.toString() !== userID.toString()) {
            return res.status(403).json({ success: false, message: 'Only the delegator can revoke this delegation' });
        }

        delegation.isActive = false;
        await delegation.save();

        return res.status(200).json({ success: true, message: 'Delegation revoked successfully' });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
