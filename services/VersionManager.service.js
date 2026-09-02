/**
 * VersionManager.service.js
 *
 * Handles all version lifecycle operations:
 *  - snapshotVersion   — saves current content as a new TemplateVersion document
 *  - rollbackToVersion — restores a prior version (creates a NEW version entry, never mutates old ones)
 *  - getVersionHistory — returns all versions for a template, newest first
 */

import { Template } from '../models/Template.model.js';
import { TemplateVersion } from '../models/TemplateVersion.model.js';
import { bustTemplateCache } from './TemplateEngine.service.js';

/**
 * Snapshot the current content of a template into a new TemplateVersion document.
 * Called internally on every create or update.
 *
 * @param {Object} params
 * @param {string} params.templateID    — Template._id
 * @param {number} params.versionNumber — The new version number to assign
 * @param {string} params.content       — Current Handlebars HTML content
 * @param {string} params.subject       — Email subject at this version
 * @param {string} params.status        — Template status at this version
 * @param {string} params.changedBy     — HumanResources._id of the editor
 * @param {string} params.changeNote    — Optional human-readable note
 * @returns {Promise<TemplateVersion>}
 */
export const snapshotVersion = async ({
    templateID,
    versionNumber,
    content,
    subject = '',
    status = 'draft',
    changedBy = null,
    changeNote = '',
}) => {
    const versionDoc = await TemplateVersion.create({
        templateID,
        versionNumber,
        content,
        subject,
        status,
        changedBy: changedBy || undefined,
        changeNote,
    });
    return versionDoc;
};

/**
 * Roll back a template to a specific historical version.
 * This does NOT overwrite old TemplateVersion documents.
 * Instead it:
 *   1. Reads the target version snapshot
 *   2. Bumps the Template.version counter
 *   3. Creates a NEW TemplateVersion with the restored content
 *   4. Updates Template.content, version, currentVersionRef
 *   5. Busts the compiled template cache
 *
 * @param {string} templateID    — Template._id
 * @param {number} targetVersion — The version number to restore
 * @param {string} changedBy     — HumanResources._id performing the rollback
 * @returns {Promise<{ template: Template, newVersion: TemplateVersion }>}
 */
export const rollbackToVersion = async (templateID, targetVersion, changedBy = null) => {
    const [template, targetSnapshot] = await Promise.all([
        Template.findById(templateID),
        TemplateVersion.findOne({ templateID, versionNumber: targetVersion }),
    ]);

    if (!template) throw new Error('Template not found');
    if (!targetSnapshot) throw new Error(`Version ${targetVersion} not found`);

    const newVersionNumber = template.version + 1;

    const newVersionDoc = await snapshotVersion({
        templateID,
        versionNumber: newVersionNumber,
        content:       targetSnapshot.content,
        subject:       targetSnapshot.subject,
        status:        template.status,
        changedBy,
        changeNote:    `Rolled back to version ${targetVersion}`,
    });

    // Bust the old compiled cache before updating
    bustTemplateCache(String(templateID), template.version);

    template.content          = targetSnapshot.content;
    template.subject          = targetSnapshot.subject;
    template.version          = newVersionNumber;
    template.currentVersionRef = newVersionDoc._id;
    template.updatedBy        = changedBy || undefined;
    await template.save();

    return { template, newVersion: newVersionDoc };
};

/**
 * Return the full version history for a template (newest first).
 *
 * @param {string} templateID
 * @returns {Promise<TemplateVersion[]>}
 */
export const getVersionHistory = async (templateID) => {
    return TemplateVersion.find({ templateID })
        .sort({ versionNumber: -1 })
        .populate('changedBy', 'firstname lastname email')
        .lean();
};
