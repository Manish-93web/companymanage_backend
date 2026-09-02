import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";

const ShiftSchema = new mongoose.Schema({
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true,
        index: true
    },
    shiftName: {
        type: String,
        required: [true, "Shift name is required"],
        trim: true
    },
    shiftCode: {
        type: String,
        required: [true, "Shift code is required"],
        uppercase: true,
        trim: true,
        maxlength: [10, "Shift code cannot exceed 10 characters"]
    },
    startTime: {
        type: String,
        required: [true, "Start time is required"],
        validate: {
            validator: function (v) {
                return /^([01]\d|2[0-3]):([0-5]\d)$/.test(v);
            },
            message: 'Start time must be in HH:MM format (24-hour), e.g., 09:00 or 14:30'
        }
    },
    endTime: {
        type: String,
        required: [true, "End time is required"],
        validate: {
            validator: function (v) {
                return /^([01]\d|2[0-3]):([0-5]\d)$/.test(v);
            },
            message: 'End time must be in HH:MM format (24-hour), e.g., 18:00 or 22:30'
        }
    },
    breakDuration: {
        type: Number,
        default: 0,
        min: [0, "Break duration cannot be negative"],
        comment: "Break duration in minutes"
    },
    workingHours: {
        type: Number,
        default: 0,
        min: [0, "Working hours cannot be negative"],
        max: [24, "Working hours cannot exceed 24 hours"]
    },
    daysOfWeek: [{
        type: Number,
        min: 0,
        max: 6,
        validate: {
            validator: function (v) {
                return v >= 0 && v <= 6;
            },
            message: 'Day of week must be between 0 (Sunday) and 6 (Saturday)'
        }
    }],
    graceMinutes: {
        type: Number,
        default: 15,
        min: [0, "Grace minutes cannot be negative"]
    },
    // Extra buffer before this shift's WhatsApp attendance digest goes out, on top of the
    // absent cutoff already implied by the late policy (graceMinutes / graceBands). The digest
    // fires at: startTime + absent cutoff + digestDelayMinutes.
    // Leave null to inherit the org's WorkingHours.digestDelayMinutes — same shift-over-org
    // precedence as graceMinutes. 0 means "send the moment the cutoff passes", which is a real
    // choice and must stay distinguishable from "not set", hence null rather than 0 as default.
    digestDelayMinutes: {
        type: Number,
        default: null,
        min: [0, "Digest delay cannot be negative"]
    },
    // Optional per-shift override of the org's tiered grace-bands late policy.
    // 'Bands' + a non-empty graceBands[] here supersedes WorkingHours for this shift.
    // See utils/graceBands.js (resolveGraceBandConfig) for precedence.
    lateComingMode: {
        type: String,
        enum: ['Simple', 'Bands'],
        default: 'Simple'
    },
    graceBands: [{
        label: { type: String, default: "" },
        fromMin: { type: Number, default: 0 },
        toMin: { type: Number, default: null },
        consequence: { type: String, enum: ['Allowed', 'HalfDay', 'FullDay', 'LOP'], required: true },
        deductionDays: { type: Number, default: 0 },
        monthlyFreeCount: { type: Number, default: null },
        escalateTo: { type: String, enum: ['HalfDay', 'FullDay', 'LOP', null], default: null },
        markStatus: { type: String, enum: ['Present', 'Half-Day', 'Absent', null], default: null },
        countsAsLate: { type: Boolean, default: true },
        color: { type: String, default: "", trim: true, match: [/^$|^#[0-9a-fA-F]{6}$/, "color must be a 6-digit hex code"] }
    }],
    lateCycle: {
        type: String,
        enum: ['Monthly', 'Weekly'],
        default: 'Monthly'
    },
    ignoreIfEffectiveHoursMet: {
        type: Boolean,
        default: false
    },
    color: {
        type: String,
        default: "#4CAF50",
        validate: {
            validator: function (v) {
                return /^#[0-9A-F]{6}$/i.test(v);
            },
            message: 'Color must be a valid hex color code (e.g., #4CAF50)'
        }
    },
    description: {
        type: String,
        default: "",
        trim: true
    },
    isActive: {
        type: Boolean,
        default: true
    },
    isNightShift: {
        type: Boolean,
        default: false,
        comment: "True if shift crosses midnight"
    }
}, {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true }
});

// Compound unique index for shift code per organization
ShiftSchema.index({ organizationID: 1, shiftCode: 1 }, { unique: true });

// Index for active shifts
ShiftSchema.index({ organizationID: 1, isActive: 1 });

// Virtual to get formatted time range
ShiftSchema.virtual('timeRange').get(function () {
    return `${this.startTime} - ${this.endTime}`;
});

// Virtual to get employee count (will be populated from EmployeeShift)
ShiftSchema.virtual('employeeCount', {
    ref: 'EmployeeShift',
    localField: '_id',
    foreignField: 'shiftID',
    count: true
});

// Pre-save hook to calculate working hours and detect night shift
ShiftSchema.pre('save', function (next) {
    // Calculate working hours
    const [startHour, startMin] = this.startTime.split(':').map(Number);
    const [endHour, endMin] = this.endTime.split(':').map(Number);

    let totalMinutes = (endHour * 60 + endMin) - (startHour * 60 + startMin);

    // Handle night shift (crosses midnight)
    if (totalMinutes < 0) {
        totalMinutes += 24 * 60; // Add 24 hours
        this.isNightShift = true;
    } else {
        this.isNightShift = false;
    }

    // Subtract break duration and convert to hours
    totalMinutes -= this.breakDuration;
    this.workingHours = Math.max(0, totalMinutes / 60);

    next();
});

// Method to check if shift is applicable on a given day
ShiftSchema.methods.isApplicableOnDay = function (dayOfWeek) {
    return this.daysOfWeek.includes(dayOfWeek);
};

// Method to check if a time is within shift hours
ShiftSchema.methods.isWithinShiftHours = function (time) {
    const [hour, min] = time.split(':').map(Number);
    const [startHour, startMin] = this.startTime.split(':').map(Number);
    const [endHour, endMin] = this.endTime.split(':').map(Number);

    const timeMinutes = hour * 60 + min;
    const startMinutes = startHour * 60 + startMin;
    let endMinutes = endHour * 60 + endMin;

    // Handle night shift
    if (this.isNightShift) {
        endMinutes += 24 * 60;
        if (timeMinutes < startMinutes) {
            return timeMinutes + 24 * 60 <= endMinutes;
        }
    }

    return timeMinutes >= startMinutes && timeMinutes <= endMinutes;
};

// Method to check if employee is late
ShiftSchema.methods.isLate = function (checkInTime) {
    const [hour, min] = checkInTime.split(':').map(Number);
    const [startHour, startMin] = this.startTime.split(':').map(Number);

    const checkInMinutes = hour * 60 + min;
    const startMinutes = startHour * 60 + startMin;
    const graceEndMinutes = startMinutes + this.graceMinutes;

    return checkInMinutes > graceEndMinutes;
};

// Static method to get active shifts for an organization
ShiftSchema.statics.getActiveShifts = async function (organizationID) {
    return await this.find({
        organizationID,
        isActive: true
    }).sort({ shiftName: 1 });
};

export const Shift = tenantModel("Shift", ShiftSchema);
