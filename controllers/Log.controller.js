import { Log } from "../models/Log.model.js";
import { getModel } from "../utils/modelRegistry.js";
import mongoose from "mongoose";

// field name (lowercase, no underscores) → registered Mongoose model name
const LOG_REF_FIELDS = {
    employee:           "Employee",
    employeeid:         "Employee",
    leavetype:          "LeaveType",
    leavetypeid:        "LeaveType",
    department:         "Department",
    departmentid:       "Department",
    designation:        "Designation",
    designationid:      "Designation",
    reportingmanager:   "Employee",
    reportingmanagerid: "Employee",
    shift:              "Shift",
    shiftid:            "Shift",
    organization:       "Organization",
    salarystructure:    "SalaryStructure",
    team:               "Team",
    policy:             "Policy",
};

const IS_MONGO_ID = /^[a-f\d]{24}$/i;

// Resolve any raw 24-char hex ObjectId strings in changes[] to human-readable names.
// Batches by model → one $in query per model, zero extra queries if no IDs to resolve.
const resolveChangesIds = async (logs) => {
    // Collect unique {model → Set<id>} needing resolution
    const needed = {}; // model → Set<hexId>
    for (const log of logs) {
        for (const ch of (log.changes || [])) {
            const fk = ch.field.toLowerCase().replace(/_/g, "");
            const model = LOG_REF_FIELDS[fk];
            if (!model) continue;
            const check = (v) => {
                if (typeof v === "string" && IS_MONGO_ID.test(v)) {
                    (needed[model] = needed[model] || new Set()).add(v);
                }
            };
            check(ch.oldVal);
            check(ch.newVal);
        }
    }

    if (Object.keys(needed).length === 0) return logs;

    // Batch fetch names per model
    const nameMap = {}; // "Model:hexId" → name string
    await Promise.all(
        Object.entries(needed).map(async ([modelName, idSet]) => {
            try {
                const docs = await getModel(modelName)
                    .find({ _id: { $in: [...idSet] } })
                    .select("name firstname lastname title")
                    .lean();
                for (const doc of docs) {
                    const key = `${modelName}:${doc._id.toString()}`;
                    nameMap[key] = doc.name
                        || (doc.firstname ? `${doc.firstname} ${doc.lastname || ""}`.trim() : null)
                        || doc.title
                        || null;
                }
            } catch { /* model not registered or transient error — skip */ }
        })
    );

    if (Object.keys(nameMap).length === 0) return logs;

    // Substitute names back into changes
    const resolve = (field, val) => {
        if (typeof val !== "string" || !IS_MONGO_ID.test(val)) return val;
        const fk = field.toLowerCase().replace(/_/g, "");
        const model = LOG_REF_FIELDS[fk];
        if (!model) return val;
        return nameMap[`${model}:${val}`] || val;
    };

    return logs.map(log => ({
        ...log,
        changes: (log.changes || []).map(ch => ({
            ...ch,
            oldVal: resolve(ch.field, ch.oldVal),
            newVal: resolve(ch.field, ch.newVal),
        })),
    }));
};

export const HandleGetLogs = async (req, res) => {
    try {
        const {
            module,
            action,
            startDate,
            endDate,
            performedBy,
            ipAddress,
            outcome,
            targetId,
            targetModel,
            employeeId,
            page = 1,
            limit = 20,
        } = req.query;

        let orgID = req.ORGID || req.query.organizationID;

        // Security: only authenticated Admin/HR can view logs
        if (!req.AdminId && !req.HRid && req.Role !== "Admin") {
            return res.status(403).json({
                success: false,
                message: "Access Denied: You do not have permission to view logs.",
            });
        }

        const query = {};

        if (orgID) {
            query.organizationID = orgID;
        } else if (req.HRid) {
            return res.status(400).json({
                success: false,
                message: "Organization ID is required for non-superadmin users.",
            });
        }

        if (module) query.module = module;
        if (action) query.action = action;
        if (outcome) query.outcome = outcome;
        if (ipAddress) query.ipAddress = { $regex: ipAddress, $options: "i" };

        if (startDate || endDate) {
            query.timestamp = {};
            if (startDate) query.timestamp.$gte = new Date(startDate);
            if (endDate) {
                const end = new Date(endDate);
                end.setHours(23, 59, 59, 999);
                query.timestamp.$lte = end;
            }
        }

        if (performedBy) {
            if (mongoose.isValidObjectId(performedBy)) {
                query.performedBy = performedBy;
            } else {
                query.performedByName = { $regex: performedBy, $options: "i" };
            }
        }

        if (targetId && mongoose.isValidObjectId(targetId)) {
            query.targetId = targetId;
        }

        if (targetModel) {
            query.targetModel = targetModel;
        }

        // employeeId convenience: matches logs targeting the Employee directly
        // OR logs performed by the employee. Used by the per-employee timeline view.
        if (employeeId && mongoose.isValidObjectId(employeeId)) {
            const idObj = new mongoose.Types.ObjectId(employeeId);
            const empOr = [
                { targetId: idObj, targetModel: "Employee" },
                { performedBy: idObj },
            ];
            query.$and = (query.$and || []).concat([{ $or: empOr }]);
        }

        const pageNum = Math.max(1, parseInt(page));
        const limitNum = Math.min(100, Math.max(1, parseInt(limit)));

        const [rawLogs, total] = await Promise.all([
            Log.find(query)
                .populate("organizationID", "name")
                .sort({ timestamp: -1 })
                .skip((pageNum - 1) * limitNum)
                .limit(limitNum)
                .lean(),
            Log.countDocuments(query),
        ]);

        const logs = await resolveChangesIds(rawLogs);
        const totalPages = Math.ceil(total / limitNum);

        return res.status(200).json({
            success: true,
            message: "Logs retrieved successfully",
            data: logs,
            pagination: {
                total,
                totalLogs: total,
                page: pageNum,
                limit: limitNum,
                pages: totalPages,
                totalPages,
            },
        });

    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Error fetching logs",
            error: error.message,
        });
    }
};
