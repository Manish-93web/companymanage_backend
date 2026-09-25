import jwt from 'jsonwebtoken'

// Helper function to convert time string (e.g., "7d", "1h", "30m") to milliseconds
const parseTimeToMilliseconds = (timeString) => {
    if (!timeString) return 7 * 24 * 60 * 60 * 1000 // Default: 7 days
    
    const match = timeString.match(/^(\d+)([dhms])$/i)
    if (!match) return 7 * 24 * 60 * 60 * 1000 // Default: 7 days if invalid format
    
    const value = parseInt(match[1])
    const unit = match[2].toLowerCase()
    
    const multipliers = {
        's': 1000,           // seconds
        'm': 60 * 1000,      // minutes
        'h': 60 * 60 * 1000, // hours
        'd': 24 * 60 * 60 * 1000 // days
    }
    
    return value * (multipliers[unit] || 7 * 24 * 60 * 60 * 1000)
}

// `tenantCode` (optional) pins the token to a dedicated-DB tenant. When present it is
// validated against the X-Tenant-Code header on every request (see tenantTokenGuard)
// so a mislaid/missing header fails loudly instead of silently hitting the wrong DB.
export const GenerateJwtTokenAndSetCookiesEmployee = (res, EMid, EMrole, ORGID, tenantCode = null, tokenVersion = 0) => {
    // Get token expiration from env, default to '7d' if not set
    const tokenExpiration = process.env.JWT_EMPLOYEE_TOKEN_EXPIRATION || process.env.JWT_TOKEN_EXPIRATION || '7d'
    const token = jwt.sign({ EMid, EMrole, ORGID, tokenVersion, ...(tenantCode ? { tenantCode } : {}) }, process.env.JWT_SECRET, { expiresIn: tokenExpiration })

    // Convert expiration time to milliseconds for cookie maxAge
    const maxAge = parseTimeToMilliseconds(tokenExpiration)

    res.cookie("EMtoken", token, {
        maxAge: maxAge,
        httpOnly: true,
        secure: true,
        sameSite: "none",
    })

    return token
}

export const GenerateJwtTokenAndSetCookiesHR = (res, HRid, HRrole, ORGID, tenantCode = null) => {
    // Get token expiration from env, default to '7d' if not set
    const tokenExpiration = process.env.JWT_HR_TOKEN_EXPIRATION || process.env.JWT_TOKEN_EXPIRATION || '7d'
    const token = jwt.sign({ HRid, HRrole, ORGID, ...(tenantCode ? { tenantCode } : {}) }, process.env.JWT_SECRET, { expiresIn: tokenExpiration })

    // Convert expiration time to milliseconds for cookie maxAge
    const maxAge = parseTimeToMilliseconds(tokenExpiration)

    res.cookie("HRtoken", token, {
        maxAge: maxAge,
        httpOnly: true,
        secure: true,
        sameSite: "none",
    })

    return token
}

export const GenerateJwtTokenAndSetCookiesAdmin = (res, AdminId, AdminRole, tenantCode = null) => {
    // Get token expiration from env, default to '7d' if not set
    const tokenExpiration = process.env.JWT_ADMIN_TOKEN_EXPIRATION || process.env.JWT_TOKEN_EXPIRATION || '7d'
    const token = jwt.sign({ AdminId, AdminRole, ...(tenantCode ? { tenantCode } : {}) }, process.env.JWT_SECRET, { expiresIn: tokenExpiration })

    // Convert expiration time to milliseconds for cookie maxAge
    const maxAge = parseTimeToMilliseconds(tokenExpiration)

    res.cookie("AdminToken", token, {
        maxAge: maxAge,
        httpOnly: true,
        secure: true,
        sameSite: "none",
    })

    return token
}