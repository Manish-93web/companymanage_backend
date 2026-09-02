import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";

const EmployeeShiftSchema = new mongoose.Schema({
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
    shiftID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Shift",
        required: true
    },
    assignmentType: {
        type: String,
        enum: {
            values: ["Permanent", "Temporary", "Rotating"],
            message: "{VALUE} is not a valid assignment type"
        },
        default: "Permanent"
    },
    effectiveFrom: {
        type: Date,
        required: [true, "Effective from date is required"]
    },
    effectiveTo: {
        type: Date,
        default: null,
        validate: {
            validator: function (v) {
                if (!v) return true; // null is valid
                return v > this.effectiveFrom;
            },
            message: 'Effective to date must be after effective from date'
        }
    },
    // For rotating shifts
    rotationPattern: [{
        shiftID: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Shift"
        },
        weekNumber: {
            type: Number,
            min: 1,
            max: 52,
            comment: "Week number in the rotation cycle"
        },
        daysOfWeek: [{
            type: Number,
            min: 0,
            max: 6
        }]
    }],
    rotationCycleWeeks: {
        type: Number,
        default: 4,
        min: 1,
        comment: "Number of weeks before rotation pattern repeats"
    },
    isActive: {
        type: Boolean,
        default: true,
        index: true
    },
    assignedBy: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: "assignedByType"
    },
    assignedByType: {
        type: String,
        enum: ["Admin", "HumanResources", "Employee"],
        default: "HumanResources"
    },
    notes: {
        type: String,
        default: "",
        trim: true
    },
    priority: {
        type: Number,
        default: 0,
        comment: "Higher priority assignments take precedence in case of conflicts"
    }
}, {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true }
});

// Compound indexes for efficient queries
EmployeeShiftSchema.index({ employeeID: 1, isActive: 1 });
EmployeeShiftSchema.index({ organizationID: 1, shiftID: 1 });
EmployeeShiftSchema.index({ effectiveFrom: 1, effectiveTo: 1 });
EmployeeShiftSchema.index({ employeeID: 1, effectiveFrom: 1, effectiveTo: 1 });
// Supports the batch shift-preload query: find active assignments valid for a date range
EmployeeShiftSchema.index({ employeeID: 1, isActive: 1, effectiveFrom: 1, effectiveTo: 1 });

// Virtual to check if assignment is currently active
EmployeeShiftSchema.virtual('isCurrentlyActive').get(function () {
    const now = new Date();
    const isWithinDateRange = this.effectiveFrom <= now &&
        (!this.effectiveTo || this.effectiveTo >= now);
    return this.isActive && isWithinDateRange;
});

// Pre-save validation
EmployeeShiftSchema.pre('save', async function (next) {
    // Validate rotation pattern if assignment type is Rotating
    if (this.assignmentType === 'Rotating' && (!this.rotationPattern || this.rotationPattern.length === 0)) {
        return next(new Error('Rotation pattern is required for rotating shift assignments'));
    }

    // Check for overlapping assignments for the same employee
    if (this.isNew || this.isModified('effectiveFrom') || this.isModified('effectiveTo')) {
        const overlapping = await this.constructor.findOne({
            _id: { $ne: this._id },
            employeeID: this.employeeID,
            isActive: true,
            $or: [
                // New assignment starts during existing assignment
                {
                    effectiveFrom: { $lte: this.effectiveFrom },
                    $or: [
                        { effectiveTo: null },
                        { effectiveTo: { $gte: this.effectiveFrom } }
                    ]
                },
                // New assignment ends during existing assignment
                this.effectiveTo ? {
                    effectiveFrom: { $lte: this.effectiveTo },
                    $or: [
                        { effectiveTo: null },
                        { effectiveTo: { $gte: this.effectiveTo } }
                    ]
                } : null,
                // New assignment completely contains existing assignment
                {
                    effectiveFrom: { $gte: this.effectiveFrom },
                    effectiveTo: this.effectiveTo ? { $lte: this.effectiveTo } : undefined
                }
            ].filter(Boolean)
        });

        if (overlapping) {
            return next(new Error('Employee already has an active shift assignment for this period'));
        }
    }

    next();
});

// Method to get shift for a specific date
EmployeeShiftSchema.methods.getShiftForDate = async function (date) {
    // Check if date is within assignment period
    if (date < this.effectiveFrom || (this.effectiveTo && date > this.effectiveTo)) {
        return null;
    }

    // For non-rotating shifts, return the assigned shift
    if (this.assignmentType !== 'Rotating') {
        return await mongoose.model('Shift').findById(this.shiftID);
    }

    // For rotating shifts, calculate which shift applies
    const daysSinceStart = Math.floor((date - this.effectiveFrom) / (1000 * 60 * 60 * 24));
    const weekNumber = Math.floor(daysSinceStart / 7) % this.rotationCycleWeeks + 1;
    const dayOfWeek = date.getDay();

    // Find matching rotation pattern
    const pattern = this.rotationPattern.find(p =>
        p.weekNumber === weekNumber && p.daysOfWeek.includes(dayOfWeek)
    );

    if (pattern) {
        return await mongoose.model('Shift').findById(pattern.shiftID);
    }

    // Fallback to default shift
    return await mongoose.model('Shift').findById(this.shiftID);
};

// Method to check if assignment is valid for a date
EmployeeShiftSchema.methods.isValidForDate = function (date) {
    return this.isActive &&
        date >= this.effectiveFrom &&
        (!this.effectiveTo || date <= this.effectiveTo);
};

// Static method to get current active assignment for an employee
EmployeeShiftSchema.statics.getCurrentAssignment = async function (employeeID, date = new Date()) {
    return await this.findOne({
        employeeID,
        isActive: true,
        effectiveFrom: { $lte: date },
        $or: [
            { effectiveTo: null },
            { effectiveTo: { $gte: date } }
        ]
    })
        .populate('shiftID')
        .populate('assignedBy', 'firstname lastname email')
        .sort({ priority: -1, effectiveFrom: -1 });
};

// Static method to get all assignments for an employee
EmployeeShiftSchema.statics.getEmployeeHistory = async function (employeeID) {
    return await this.find({ employeeID })
        .populate('shiftID')
        .populate('assignedBy', 'firstname lastname email')
        .sort({ effectiveFrom: -1 });
};

// Static method to get all employees on a specific shift
EmployeeShiftSchema.statics.getEmployeesOnShift = async function (shiftID, date = new Date()) {
    return await this.find({
        shiftID,
        isActive: true,
        effectiveFrom: { $lte: date },
        $or: [
            { effectiveTo: null },
            { effectiveTo: { $gte: date } }
        ]
    })
        .populate({
            path: 'employeeID',
            select: 'firstname lastname empCode email department organizationID',
            populate: [
                { path: 'department', select: 'name' },
                { path: 'organizationID', select: 'name' }
            ]
        })
        .sort({ 'employeeID.firstname': 1 });
};

export const EmployeeShift = tenantModel("EmployeeShift", EmployeeShiftSchema);
