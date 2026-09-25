// const GOOGLE_MAPS_API_KEY = process.env.GOOGLE_MAPS_API_KEY;
// const GEOCODE_BASE = 'https://maps.googleapis.com/maps/api/geocode/json';

// In-memory geocode cache — same ~100m area = same address (avoids repeated API calls)
const _geoCache = new Map();
const _geoCacheKey = (lat, lng) => `${Math.round(parseFloat(lat) * 1000) / 1000},${Math.round(parseFloat(lng) * 1000) / 1000}`;
const GEO_CACHE_MAX = 5000; // max entries to prevent memory leak

// Reverse geocode: lat,lng string → human-readable address
export const fetchLocationName = async (locationCoordinates) => {
    if (!locationCoordinates) return null;

    try {
        const [lat, lng] = locationCoordinates.split(',').map(c => c.trim());
        if (!lat || !lng) return null;

        // Check cache first
        const cacheKey = _geoCacheKey(lat, lng);
        if (_geoCache.has(cacheKey)) return _geoCache.get(cacheKey);

        let result = null;

        // if (GOOGLE_MAPS_API_KEY) {
        //     const response = await fetch(`${GEOCODE_BASE}?latlng=${lat},${lng}&key=${GOOGLE_MAPS_API_KEY}`);
        //     if (response.ok) {
        //         const data = await response.json();
        //         if (data.status === 'OK' && data.results?.length > 0) {
        //             result = data.results[0].formatted_address;
        //         }
        //     }
        // }

        // Fallback to Nominatim if Google didn't work
        // if (!result) {
        //     const response = await fetch(
        //         `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}`,
        //         { headers: { 'User-Agent': 'DigitalBrandAI/1.0', 'Accept-Language': 'en' } }
        //     );
        //     if (response.ok) {
        //         const data = await response.json();
        //         result = data.display_name || null;
        //     }
        // }

        // // Cache the result
        // if (result) {
        //     if (_geoCache.size >= GEO_CACHE_MAX) _geoCache.clear(); // prevent memory leak
        //     _geoCache.set(cacheKey, result);
        // }
        return "";
    } catch (error) {
        return null;
    }
};

// Haversine distance — returns meters
export const calculateDistance = (lat1, lon1, lat2, lon2) => {
    const toRad = x => x * Math.PI / 180;
    const R = 6371e3;
    const φ1 = toRad(lat1), φ2 = toRad(lat2);
    const Δφ = toRad(lat2 - lat1), Δλ = toRad(lon2 - lon1);
    const a = Math.sin(Δφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

// Forward geocode: address string → { lat, lng, displayName }
export const forwardGeocode = async (address) => {
    if (!address) return null;

    try {
        // if (GOOGLE_MAPS_API_KEY) {
        //     const response = await fetch(
        //         `${GEOCODE_BASE}?address=${encodeURIComponent(address)}&key=${GOOGLE_MAPS_API_KEY}`
        //     );
        //     if (response.ok) {
        //         const data = await response.json();
        //         if (data.status === 'OK' && data.results?.length > 0) {
        //             const result = data.results[0];
        //             return {
        //                 lat: result.geometry.location.lat.toString(),
        //                 lng: result.geometry.location.lng.toString(),
        //                 displayName: result.formatted_address
        //             };
        //         }
        //     }
        // }

        // Fallback to Nominatim
        const response = await fetch(
            `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(address)}&limit=1`,
            { headers: { 'User-Agent': 'DigitalBrandAI/1.0', 'Accept-Language': 'en' } }
        );
        if (!response.ok) return null;
        const data = await response.json();
        if (data?.length > 0) {
            return { lat: data[0].lat, lng: data[0].lon, displayName: data[0].display_name };
        }
        return null;
    } catch (error) {
        return null;
    }
};

// Resolve the effective geofence radius for a ClientLocation given an employee's
// designation and department.  Priority: Designation override → Department override → Base radius.
export const resolveEffectiveRadius = (clientLocation, designationID = null, departmentID = null) => {
    let radius = clientLocation.radiusMeters || 200;

    if (designationID && clientLocation.radiusOverrideByDesignation?.length > 0) {
        const override = clientLocation.radiusOverrideByDesignation.find(
            r => r.designationID?.toString() === designationID.toString()
        );
        if (override) return override.radiusMeters;
    }

    if (departmentID && clientLocation.radiusOverrideByDepartment?.length > 0) {
        const override = clientLocation.radiusOverrideByDepartment.find(
            r => r.departmentID?.toString() === departmentID.toString()
        );
        if (override) return override.radiusMeters;
    }

    return radius;
};

// Detect which geo-fence zones a point falls within.
// Returns sorted array of { _id, name, address, distance, radius } (nearest first).
export const detectZones = (lat, lng, locations, designationID = null, departmentID = null) => {
    const matches = [];
    for (const loc of locations) {
        const locLat = parseFloat(loc.location.lat);
        const locLng = parseFloat(loc.location.lng);
        const distance = calculateDistance(lat, lng, locLat, locLng);
        const radius = resolveEffectiveRadius(loc, designationID, departmentID);

        if (distance <= radius) {
            matches.push({ _id: loc._id, name: loc.name, address: loc.address, distance: Math.round(distance), radius });
        }
    }
    return matches.sort((a, b) => a.distance - b.distance);
};

// IP-based location fallback (no Google Maps needed for this)
export const fetchLocationByIP = async (ip) => {
    if (!ip || ip === '::1' || ip === '127.0.0.1') return null;

    try {
        const response = await fetch(`http://ip-api.com/json/${ip}`);
        if (!response.ok) return null;
        const data = await response.json();
        if (data.status === 'success') {
            return { lat: data.lat, lng: data.lon, city: data.city, region: data.regionName, country: data.country };
        }
        return null;
    } catch (error) {
        return null;
    }
};
