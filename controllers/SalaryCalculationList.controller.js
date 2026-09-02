import { SalaryCalculation } from '../models/SalaryCalculation.model.js';
import { Employee } from '../models/Employee.model.js';
import { resolveListOrgIds } from '../utils/orgScopeGuard.js';

/**
 * Get all salary calculations with filters
 * GET /api/v1/salary-calculation/all
 */
export const HandleGetAllCalculations = async (req, res) => {
    try {
        const { month, year, organizationID, employeeID } = req.query;
        const filter = {};

        if (month) filter.month = parseInt(month);
        if (year) filter.year = parseInt(year);

        // Org scope filter: own tree ∪ explicit multi-org grant, narrowed by an optional
        // requested organizationID — never widened by it (docs/ORG_SCOPE.md). Was a bare
        // `organizationID || req.ORGID` before, letting any HR list another tenant's
        // salary calculations by passing its org id.
        const orgIDs = await resolveListOrgIds(req, organizationID);
        if (orgIDs !== null) {
            filter.organizationID = { $in: orgIDs };
        }

        // Filter by specific employee if provided
        if (employeeID) {
            filter.employee = employeeID;
        }

        const calculations = await SalaryCalculation.find(filter)
            .populate({
                path: 'employee',
                select: 'firstname lastname empCode designation',
                populate: {
                    path: 'designation',
                    select: 'name'
                }
            })
            .sort({ createdAt: -1 });

        return res.status(200).json({
            success: true,
            data: calculations
        });
    } catch (error) {
        // console.error("Error fetching salary calculations:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to fetch salary calculations"
        });
    }
};
