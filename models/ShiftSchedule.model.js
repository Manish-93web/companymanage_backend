import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";

const ShiftScheduleSchema = new mongoose.Schema({
    employeeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        required: true,
        index: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true,
        index: true
    },
    date: {
        type: Date,
        required: [true, "Date is required"],
        index: true
    },
    shiftID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Shift",
        required: function() { return this.type === 'Shift'; }
    },
    type: {
        type: String,
        enum: ["Shift", "WeeklyOff", "Holiday", "Leave"],
        default: "Shift"
    },
    isOverride: {
        type: Boolean,
        default: false,
        comment: "True if this is a manual override of regular schedule"
    },
    overrideReason: {
        type: String,
        default: "",
        trim: true
    },
    status: {
        type: String,
        enum: ["Scheduled", "Confirmed", "Cancelled", "Completed"],
        default: "Scheduled"
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: "createdByType"
    },
    createdByType: {
        type: String,
        enum: ["Admin", "HumanResources"],
        default: "HumanResources"
    },
    notes: {
        type: String,
        default: "",
        trim: true
    }
}, {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true }
});

// Ensure one schedule per employee per date
ShiftScheduleSchema.index({ employeeID: 1, date: 1 }, { unique: true });

// Compound indexes for efficient queries
ShiftScheduleSchema.index({ organizationID: 1, date: 1 });
ShiftScheduleSchema.index({ shiftID: 1, date: 1 });
ShiftScheduleSchema.index({ date: 1, status: 1 });

// Virtual to check if schedule is for today
ShiftScheduleSchema.virtual('isToday').get(function () {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const scheduleDate = new Date(this.date);
    scheduleDate.setUTCHours(0, 0, 0, 0);
    return scheduleDate.getTime() === today.getTime();
});

// Virtual to check if schedule is in the past
ShiftScheduleSchema.virtual('isPast').get(function () {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const scheduleDate = new Date(this.date);
    scheduleDate.setUTCHours(0, 0, 0, 0);
    return scheduleDate.getTime() < today.getTime();
});

// Pre-save hook to normalize date (remove time component)
ShiftScheduleSchema.pre('save', function (next) {
    if (this.date) {
        const normalizedDate = new Date(this.date);
        normalizedDate.setUTCHours(0, 0, 0, 0);
        this.date = normalizedDate;
    }
    next();
});

// Static method to get schedule for a specific date
ShiftScheduleSchema.statics.getScheduleForDate = async function (employeeID, date) {
    const normalizedDate = new Date(date);
    normalizedDate.setUTCHours(0, 0, 0, 0);

    return await this.findOne({
        employeeID,
        date: normalizedDate
    })
        .populate('shiftID')
        .populate('createdBy', 'firstname lastname email');
};

// Static method to get employee's schedule for a date range
ShiftScheduleSchema.statics.getScheduleRange = async function (employeeID, startDate, endDate) {
    const normalizedStart = new Date(startDate);
    normalizedStart.setUTCHours(0, 0, 0, 0);

    const normalizedEnd = new Date(endDate);
    normalizedEnd.setUTCHours(23, 59, 59, 999);

    // Add buffer to handle timezone differences
    const searchStart = new Date(normalizedStart);
    searchStart.setDate(searchStart.getDate() - 1);

    const searchEnd = new Date(normalizedEnd);
    searchEnd.setDate(searchEnd.getDate() + 1);

    const query = {
        employeeID,
        date: {
            $gte: searchStart,
            $lte: searchEnd
        }
    };

    const result = await this.find(query)
        .populate('shiftID')
        .sort({ date: 1 });

    return result;
};

// Static method to get all schedules for a specific date
ShiftScheduleSchema.statics.getSchedulesForDate = async function (organizationID, date) {
    const normalizedDate = new Date(date);
    normalizedDate.setUTCHours(0, 0, 0, 0);

    const query = {
        date: normalizedDate
    };

    if (organizationID && organizationID !== "All") {
        query.organizationID = organizationID;
    }

    return await this.find(query)
        .populate('employeeID', 'firstname lastname empCode email department')
        .populate('shiftID')
        .sort({ 'shiftID.startTime': 1, 'employeeID.firstname': 1 });
};

// Static method to get month view
ShiftScheduleSchema.statics.getMonthSchedule = async function (organizationID, year, month) {
    const startDate = new Date(year, month - 1, 1);
    startDate.setUTCHours(0, 0, 0, 0);

    const endDate = new Date(year, month, 0);
    endDate.setUTCHours(23, 59, 59, 999);

    const query = {
        date: {
            $gte: startDate,
            $lte: endDate
        }
    };

    if (organizationID && organizationID !== "All") {
        query.organizationID = organizationID;
    }

    return await this.find(query)
        .populate('employeeID', 'firstname lastname empCode email')
        .populate('shiftID')
        .sort({ date: 1, 'shiftID.startTime': 1 });
};

// Static method to bulk create schedules
ShiftScheduleSchema.statics.bulkCreateSchedules = async function (schedules) {
    // Normalize dates
    const normalizedSchedules = schedules.map(schedule => {
        const normalizedDate = new Date(schedule.date);
        normalizedDate.setUTCHours(0, 0, 0, 0);
        return {
            ...schedule,
            date: normalizedDate
        };
    });

    // Use insertMany with ordered: false to continue on duplicate key errors
    try {
        return await this.insertMany(normalizedSchedules, { ordered: false });
    } catch (error) {
        // Handle duplicate key errors gracefully
        if (error.code === 11000) {
            return {
                success: true,
                message: "Some schedules already exist and were skipped",
                insertedCount: error.result?.nInserted || 0
            };
        }
        throw error;
    }
};

// Static method to get shift coverage for a date
ShiftScheduleSchema.statics.getShiftCoverage = async function (organizationID, date) {
    const normalizedDate = new Date(date);
    normalizedDate.setUTCHours(0, 0, 0, 0);

    const query = {
        date: normalizedDate,
        status: { $in: ["Scheduled", "Confirmed"] }
    };

    if (organizationID && organizationID !== "All") {
        query.organizationID = organizationID;
    }

    const schedules = await this.find(query)
        .populate('shiftID')
        .populate('employeeID', 'firstname lastname empCode');

    // Group by shift
    const coverage = {};
    schedules.forEach(schedule => {
        const shiftId = schedule.shiftID._id.toString();
        if (!coverage[shiftId]) {
            coverage[shiftId] = {
                shift: schedule.shiftID,
                employees: [],
                count: 0
            };
        }
        coverage[shiftId].employees.push(schedule.employeeID);
        coverage[shiftId].count++;
    });

    return Object.values(coverage);
};

export const ShiftSchedule = tenantModel("ShiftSchedule", ShiftScheduleSchema);
