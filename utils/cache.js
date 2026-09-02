// A simple in-memory LRU-like cache utility for static/infrequently changed configuration data
// to reduce database queries during high-load periods.

class SimpleCache {
    constructor() {
        this.cache = new Map();
        // Clean up expired items every 5 minutes
        setInterval(() => this._cleanup(), 5 * 60 * 1000);
    }

    /**
     * Get an item from the cache
     * @param {string} key 
     * @returns {any|null} The cached value, or null if not found/expired
     */
    get(key) {
        const item = this.cache.get(key);
        if (!item) return null;

        if (Date.now() > item.expiry) {
            this.cache.delete(key);
            return null;
        }

        return item.value;
    }

    /**
     * Set an item in the cache
     * @param {string} key 
     * @param {any} value 
     * @param {number} ttlMinutes Time to live in minutes (default 15)
     */
    set(key, value, ttlMinutes = 15) {
        const expiry = Date.now() + (ttlMinutes * 60 * 1000);
        this.cache.set(key, { value, expiry });
    }

    /**
     * Delete an item from the cache
     * @param {string} key
     */
    delete(key) {
        this.cache.delete(key);
    }

    /**
     * Delete all keys starting with a given prefix (e.g. "Flag:allowCrossOrgManagers:")
     * @param {string} prefix
     */
    deleteByPrefix(prefix) {
        for (const key of this.cache.keys()) {
            if (key.startsWith(prefix)) this.cache.delete(key);
        }
    }

    /**
     * Clear the entire cache
     */
    clear() {
        this.cache.clear();
    }

    /**
     * Internal cleanup to remove expired items
     */
    _cleanup() {
        const now = Date.now();
        for (const [key, item] of this.cache.entries()) {
            if (now > item.expiry) {
                this.cache.delete(key);
            }
        }
    }
}

// Export a singleton instance
export const memoryCache = new SimpleCache();
