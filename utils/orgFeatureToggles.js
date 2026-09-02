// Single source of truth for reading per-org module on/off switches.
// Bucket value (featuresConfig.moduleToggles[key]) wins if the org has been
// saved since the moduleToggles migration; otherwise falls back to the
// legacy named field (pre-migration data), otherwise the registry default.
// This fallback is what lets existing tenants keep working unchanged until
// their org is next saved via Update Organization — no bulk data migration
// is required. See config/planRegistry.js FEATURE_REGISTRY and
// models/Organization.model.js featuresConfig.moduleToggles.
export const getByPath = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

export function getModuleToggle(org, key, { legacyPath, defaultOn = false } = {}) {
    const bucketVal = org?.featuresConfig?.moduleToggles?.[key];
    if (bucketVal !== undefined) return defaultOn ? bucketVal !== false : bucketVal === true;
    const legacyVal = legacyPath ? getByPath(org, legacyPath) : undefined;
    if (legacyVal !== undefined) return defaultOn ? legacyVal !== false : legacyVal === true;
    return defaultOn;
}
