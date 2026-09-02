import OrganizationType from "../models/OrganizationType.model.js";
import { logAction } from "../utils/logger.js";

// Create Organization Type
export const HandleCreateOrganizationType = async (req, res) => {
    try {
        const { name, description } = req.body;

        if (!name) {
            return res.status(400).json({ success: false, message: "Organization Type Name is required" });
        }

        const existingType = await OrganizationType.findOne({ name });
        if (existingType) {
            return res.status(400).json({ success: false, message: "Organization Type already exists" });
        }

        const newType = await OrganizationType.create({ name, description });

        logAction(req, "CREATE", "Organization", newType._id, "OrganizationType", null, newType.toObject(), `New Organization Type Created: ${newType.name}`);

        return res.status(201).json({ success: true, message: "Organization Type created successfully", data: newType });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Get All Organization Types
export const HandleGetAllOrganizationTypes = async (req, res) => {
    try {
        const types = await OrganizationType.find().sort({ createdAt: 1 });
        return res.status(200).json({ success: true, data: types });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Update Organization Type
export const HandleUpdateOrganizationType = async (req, res) => {
    try {
        const { id } = req.params;
        const { name, description } = req.body;

        // Fetch first: needed both as the existence check AND as the audit-log "before" state.
        // This block previously read `if (!updatedType)` — a variable that was never assigned
        // (leftover from a refactor), so EVERY call to this endpoint threw a ReferenceError
        // before reaching the update. Found by an eslint no-undef sweep, 2026-08-11.
        const oldType = await OrganizationType.findById(id);
        if (!oldType) {
            return res.status(404).json({ success: false, message: "Organization Type not found" });
        }

        const finalUpdatedType = await OrganizationType.findByIdAndUpdate(
            id,
            { name, description },
            { new: true, runValidators: true }
        );

        logAction(req, "UPDATE", "Organization", finalUpdatedType._id, "OrganizationType", oldType.toObject(), finalUpdatedType.toObject(), `Organization Type Updated: ${finalUpdatedType.name}`);

        return res.status(200).json({ success: true, message: "Organization Type updated successfully", data: finalUpdatedType });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Delete Organization Type
export const HandleDeleteOrganizationType = async (req, res) => {
    try {
        const { id } = req.params;

        // Check for protected types (optional, but good practice to prevent deleting 'Standalone')
        const type = await OrganizationType.findById(id);
        if (!type) {
             return res.status(404).json({ success: false, message: "Organization Type not found" });
        }
        
        if (["standalone", "headoffice", "vertical", "subvertical", "center"].includes(type.slug)) {
             return res.status(400).json({ success: false, message: "Cannot delete system default organization types." });
        }

        await OrganizationType.findByIdAndDelete(id);

        logAction(req, "DELETE", "Organization", id, "OrganizationType", type.toObject(), null, `Organization Type Deleted: ${type.name}`);

        return res.status(200).json({ success: true, message: "Organization Type deleted successfully" });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}
