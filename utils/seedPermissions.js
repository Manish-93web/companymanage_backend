import { Permission } from "../models/Permission.model.js";
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const seedPermissionsRegistry = async () => {
    try {
        // Read permissions from the Dynamic JSON config file
        const configPath = path.join(__dirname, '../config/permissions_registry.json');
        
        if (!fs.existsSync(configPath)) {
            console.error(`[SEED] Config file not found at ${configPath}`);
            return { success: false, error: "Config file missing" };
        }

        const rawData = fs.readFileSync(configPath, 'utf8');
        const permissionsList = JSON.parse(rawData);

        console.log(`--- Starting Dynamic Permission Seeding (${permissionsList.length} items) ---`);
        let added = 0;
        let updated = 0;

        for (const p of permissionsList) {
            const existing = await Permission.findOne({ key: p.key });
            if (existing) {
                // Update existing to ensure UI config or labels are synced with latest JSON
                await Permission.updateOne({ key: p.key }, { $set: p });
                updated++;
            } else {
                await Permission.create(p);
                added++;
            }
        }

        console.log(`--- Seeding Complete: ${added} added, ${updated} updated ---`);
        return { success: true, added, updated };
    } catch (error) {
        console.error("[SEED] Permission Seeding Failed:", error);
        return { success: false, error: error.message };
    }
};
