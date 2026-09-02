import { Attendance } from "../models/Attendance.model.js"
import { Employee } from "../models/Employee.model.js"
import { Organization } from "../models/Organization.model.js"
import { deputedInEmployeeIDs } from "../utils/assignmentResolver.js"

const KIOSK_ORG_ID = "69030f8c35e719864a89ca98"

// Returns a random point within maxMeters of the given lat/lng
const jitterLocation = (lat, lng, maxMeters = 50) => {
    const latNum = parseFloat(lat)
    const lngNum = parseFloat(lng)
    const r = Math.random() * maxMeters
    const theta = Math.random() * 2 * Math.PI
    const deltaLat = (r * Math.cos(theta)) / 111320
    const deltaLng = (r * Math.sin(theta)) / (111320 * Math.cos(latNum * Math.PI / 180))
    return {
        lat: (latNum + deltaLat).toFixed(7),
        lng: (lngNum + deltaLng).toFixed(7),
        distance: Math.round(r * 100) / 100,
    }
}

const normalizeDate = (date) => {
    const d = new Date(date)
    if (typeof date === 'string' && !date.includes('T') && !isNaN(d.getTime())) {
        return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()))
    }
    d.setUTCHours(0, 0, 0, 0)
    return d
}

// GET /api/v1/kiosk/employees
export const HandleKioskGetEmployees = async (req, res) => {
    try {
        // Union in employees deputed IN to this kiosk's org (working here, home org
        // elsewhere) — a plain organizationID match misses anyone whose home org changed
        // away from KIOSK_ORG_ID while they're still physically deputed here.
        const deputedInIDs = await deputedInEmployeeIDs([KIOSK_ORG_ID])
        const employees = await Employee.find(
            { $or: [{ organizationID: KIOSK_ORG_ID }, { _id: { $in: deputedInIDs } }], status: 'Active' },
            { firstname: 1, lastname: 1, empCode: 1, _id: 1 }
        ).sort({ firstname: 1 })

        return res.status(200).json({
            success: true,
            employees,
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || "Server error" })
    }
}

// POST /api/v1/kiosk/mark-attendance
export const HandleKioskMarkAttendance = async (req, res) => {
    try {
        const { employeeID, type, time, date } = req.body

        if (!employeeID || !type || !time) {
            return res.status(400).json({ success: false, message: "employeeID, type, and time are required" })
        }
        if (!['checkIn', 'checkOut'].includes(type)) {
            return res.status(400).json({ success: false, message: "type must be 'checkIn' or 'checkOut'" })
        }

        // Validate employee belongs to (or is deputed in to) this org — same union as
        // HandleKioskGetEmployees, so anyone the list shows can actually punch here.
        const deputedInIDs = await deputedInEmployeeIDs([KIOSK_ORG_ID])
        const employee = await Employee.findOne({
            _id: employeeID,
            $or: [{ organizationID: KIOSK_ORG_ID }, { _id: { $in: deputedInIDs } }],
            status: 'Active'
        })
        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" })
        }

        // Get org location
        const org = await Organization.findById(KIOSK_ORG_ID, 'location name')
        const orgLat = org?.location?.lat || null
        const orgLng = org?.location?.lng || null
        const locationName = org?.location?.address || org?.name || "Office"

        // Apply random jitter within 50m so coords look natural
        let locationStr = locationName
        let jitteredDistance = 0
        if (orgLat && orgLng) {
            const jitter = jitterLocation(orgLat, orgLng, 50)
            locationStr = `${jitter.lat}, ${jitter.lng}`
            jitteredDistance = jitter.distance
        }

        // Build target date + time (time may be HH:MM or HH:MM:SS)
        const targetDate = date ? normalizeDate(new Date(date)) : normalizeDate(new Date())
        const [hours, minutes, seconds = 0] = time.split(':').map(Number)
        const actionTime = new Date(targetDate)
        actionTime.setHours(hours, minutes, seconds, 0)

        let attendance = await Attendance.findOne({ employee: employeeID, date: targetDate })

        if (type === 'checkIn') {
            // Block if already has active session
            if (attendance && attendance.logs.length > 0) {
                const lastLog = attendance.logs[attendance.logs.length - 1]
                if (!lastLog.checkOut) {
                    return res.status(400).json({
                        success: false,
                        message: "Already checked in. Please check out first."
                    })
                }
            }

            // Match exact log shape from HandleCheckIn (self check-in style)
            const newLog = {
                checkIn: actionTime,
                checkOut: null,
                location: locationStr,
                locationName: locationName,
                device: null,
                checkInDistance: jitteredDistance,
                checkInStatus: 'On-site',
                isManual: false,
                markedBy: null,
                clientLocationID: null,
                visitPhoto: null,
            }

            if (!attendance) {
                attendance = await Attendance.create({
                    employee: employeeID,
                    date: targetDate,
                    // Home org, not KIOSK_ORG_ID — Attendance.organizationID is always the
                    // employee's home org platform-wide (matches self check-in's
                    // saveCheckInLog), so a deputed-in employee punching at this kiosk
                    // doesn't strand new records under the host org the way their pre-fix
                    // history did (see scripts/backfillAttendanceOrgSnapshot.js). For an
                    // employee whose home IS this kiosk's org, this is the same value.
                    organizationID: employee.organizationID,
                    remarks: "",
                    logs: [newLog],
                    approvalDetails: { status: 'Approved' },
                })
            } else {
                attendance.logs.push(newLog)
                await attendance.save()
            }

            return res.status(200).json({
                success: true,
                message: `Check-in recorded for ${employee.firstname}${employee.lastname ? ' ' + employee.lastname : ''} at ${time}`,
                attendanceId: attendance._id,
            })
        }

        if (type === 'checkOut') {
            if (!attendance || attendance.logs.length === 0) {
                return res.status(400).json({ success: false, message: "No check-in found for today." })
            }

            const lastLogIdx = attendance.logs.length - 1
            const lastLog = attendance.logs[lastLogIdx]

            if (lastLog.checkOut) {
                return res.status(400).json({ success: false, message: "Already checked out." })
            }

            // Validation: checkout cannot be before check-in
            if (actionTime < new Date(lastLog.checkIn)) {
                return res.status(400).json({ success: false, message: "Check-out time cannot be before check-in time." })
            }

            // Match exact log shape from HandleCheckOut (self check-out style)
            attendance.logs[lastLogIdx].checkOut = actionTime
            attendance.logs[lastLogIdx].checkOutLocation = locationStr
            attendance.logs[lastLogIdx].checkOutLocationName = locationName
            attendance.logs[lastLogIdx].checkOutDevice = null
            attendance.logs[lastLogIdx].checkOutStatus = 'On-site'
            attendance.logs[lastLogIdx].checkOutDistance = jitteredDistance

            attendance.markModified('logs')
            await attendance.save()

            return res.status(200).json({
                success: true,
                message: `Check-out recorded for ${employee.firstname}${employee.lastname ? ' ' + employee.lastname : ''} at ${time}`,
                attendanceId: attendance._id,
            })
        }
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || "Server error" })
    }
}

// POST /api/v1/kiosk/update-timestamps
export const HandleKioskUpdateTimestamps = async (req, res) => {
    try {
        const { attendanceId, type } = req.body

        if (!attendanceId || !type) {
            return res.status(400).json({ success: false, message: "attendanceId and type are required" })
        }
        if (!['checkIn', 'checkOut'].includes(type)) {
            return res.status(400).json({ success: false, message: "type must be 'checkIn' or 'checkOut'" })
        }

        const attendance = await Attendance.findById(attendanceId)
        if (!attendance) {
            return res.status(404).json({ success: false, message: "Attendance record not found" })
        }

        if (attendance.logs.length === 0) {
            return res.status(400).json({ success: false, message: "No logs found in this attendance record" })
        }

        const lastLog = attendance.logs[attendance.logs.length - 1]
        const updateFields = {}

        if (type === 'checkIn') {
            const checkInTime = lastLog.checkIn
            if (!checkInTime) {
                return res.status(400).json({ success: false, message: "No check-in time found in the last log" })
            }
            updateFields.createdAt = new Date(checkInTime)
            updateFields.updatedAt = new Date(checkInTime)
        } else {
            const checkOutTime = lastLog.checkOut
            if (!checkOutTime) {
                return res.status(400).json({ success: false, message: "No check-out time found in the last log" })
            }
            updateFields.updatedAt = new Date(checkOutTime)
        }

        // Direct update on collection to bypass mongoose automatic timestamps update
        await Attendance.collection.updateOne(
            { _id: attendance._id },
            { $set: updateFields }
        )

        return res.status(200).json({
            success: true,
            message: `Timestamps updated successfully for ${type}`,
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || "Server error" })
    }
}
