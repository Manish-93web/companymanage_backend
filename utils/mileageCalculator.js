// Shared GPS-mileage computation — used by both the HTTP mileage report
// (LocationTracking.controller.js HandleGetMileageReport) and the monthly
// auto-travel-claim cron job (services/notificationScheduler.js), so the
// Haversine-grouping logic lives in exactly one place.
import { LocationTracking } from "../models/LocationTracking.model.js";
import { calculateDistance } from "./geocoding.js";

const toDateOnly = (d) => {
    const date = new Date(d);
    date.setHours(0, 0, 0, 0);
    return date;
};

// Returns, per employee (from the given list of {_id, firstname, lastname, empCode}):
// { employee, totalDistanceKm, daysActive, daysInRange, days: [{date, distanceKm, pingCount}] }
export const computeMileageForEmployees = async (employees, startDate, endDate) => {
    if (!employees.length) return [];

    const empIDs = employees.map(e => e._id);
    const start = toDateOnly(startDate);
    const end = toDateOnly(endDate);

    const pings = await LocationTracking.find({
        employeeID: { $in: empIDs },
        sessionDate: { $gte: start, $lte: end }
    }, 'employeeID lat lng sessionDate timestamp').sort({ employeeID: 1, timestamp: 1 }).lean();

    // Every calendar date in range, as YYYY-MM-DD, for coverage gap detection.
    const allDates = [];
    for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
        allDates.push(new Date(d).toISOString().slice(0, 10));
    }

    // Group pings by employeeID -> sessionDate -> ordered points
    const byEmployee = new Map();
    for (const p of pings) {
        const empKey = p.employeeID.toString();
        const dateKey = new Date(p.sessionDate).toISOString().slice(0, 10);
        if (!byEmployee.has(empKey)) byEmployee.set(empKey, new Map());
        const byDate = byEmployee.get(empKey);
        if (!byDate.has(dateKey)) byDate.set(dateKey, []);
        byDate.get(dateKey).push(p);
    }

    return employees.map(emp => {
        const byDate = byEmployee.get(emp._id.toString()) || new Map();
        let totalMeters = 0;
        const days = allDates.map(dateKey => {
            const dayPings = byDate.get(dateKey) || [];
            let distance = 0;
            for (let i = 1; i < dayPings.length; i++) {
                distance += calculateDistance(dayPings[i - 1].lat, dayPings[i - 1].lng, dayPings[i].lat, dayPings[i].lng);
            }
            totalMeters += distance;
            return { date: dateKey, distanceKm: Math.round(distance / 10) / 100, pingCount: dayPings.length };
        });
        const daysActive = days.filter(d => d.pingCount > 0).length;

        return {
            employee: { _id: emp._id, firstname: emp.firstname, lastname: emp.lastname, empCode: emp.empCode },
            totalDistanceKm: Math.round(totalMeters / 10) / 100,
            daysActive,
            daysInRange: allDates.length,
            days,
        };
    });
};
