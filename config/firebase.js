import admin from 'firebase-admin';
import fs from 'fs';
import path from 'path';

let initialized = false;

export const initializeFirebase = () => {
    if (initialized) return admin;

    try {
        const keyPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH || './config/firebase-service-account.json';
        const absolutePath = path.resolve(keyPath);

        if (!fs.existsSync(absolutePath)) {
            console.warn(`[Firebase] Service account file not found at ${absolutePath} — push notifications disabled`);
            return null;
        }

        const serviceAccount = JSON.parse(fs.readFileSync(absolutePath, 'utf8'));

        admin.initializeApp({
            credential: admin.credential.cert(serviceAccount),
            projectId: serviceAccount.project_id,
        });

        initialized = true;
        console.log(`[Firebase] Initialized for project: ${serviceAccount.project_id}`);
        return admin;
    } catch (error) {
        console.error('[Firebase] Initialization failed:', error.message);
        return null;
    }
};

export const isFirebaseReady = () => initialized;

export default admin;
