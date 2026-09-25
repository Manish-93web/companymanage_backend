// ─────────────────────────────────────────────────────────────────────────────
//  separationEffects  —  everything that must happen when an employee is relieved
// ─────────────────────────────────────────────────────────────────────────────
//  WHY THIS IS A SHARED MODULE AND NOT INLINE IN THE CONTROLLER
//
//  Relieving an employee is not one write. It is a cascade: pending approvals have to
//  be closed, active deputations completed, shift assignments ended, live location
//  tracking switched off. There are now TWO ways to be relieved —
//
//    1. `HandleRelieveEmployee`      — HR presses the button
//    2. `runSeparationRelieveJob`    — the last working day passed (nightly sweep)
//
//  — and if only the first one runs the cascade, the second produces an employee who is
//  Inactive but still has leave requests sitting in a manager's queue, an Active
//  deputation still resolving their payroll organization, and live GPS tracking running
//  on someone who no longer works here. Every one of those is silent: nothing errors,
//  the employee simply looks retired while half the system still treats them as staff.
//
//  So both paths call THIS. Adding a new side effect means adding it here once.
// ─────────────────────────────────────────────────────────────────────────────
import { Employee } from '../models/Employee.model.js'
import { Leave } from '../models/Leave.model.js'
import { WFHODRequest } from '../models/WFHODRequest.model.js'
import { RegularizationRequest } from '../models/RegularizationRequest.model.js'
import { CompOffRequest } from '../models/CompOffRequest.model.js'
import { ShiftSwapRequest } from '../models/ShiftSwapRequest.model.js'
import { Appraisal } from '../models/Appraisal.model.js'
import { EmployeeShift } from '../models/EmployeeShift.model.js'
import { Deputation } from '../models/Deputation.model.js'

/**
 * The separation status an employee ends on, given why they left.
 *
 * ⚠️ 'Absconding' — NOT the past-tense 'Absconded'. Employee.separationStatus's enum
 * contains only the former, but `findByIdAndUpdate` skips validators by default, so
 * every absconding relieve silently wrote an invalid value straight to the database
 * for as long as this mapping existed in two places with the wrong spelling in one.
 * SEPARATION_IN_PROGRESS_STATUSES (config/enums.js) still matches the bad value so the
 * LWD sweep can pick up the rows already written that way.
 */
export const finalSeparationStatusFor = (reason) =>
    reason === 'Termination' ? 'Terminated'
        : reason === 'Absconding' ? 'Absconding'
            : 'Relieved'

const CANCEL_NOTE = 'Auto-cancelled: employee relieved'

/**
 * Close everything that must not outlive the employee.
 *
 * Does NOT touch the Resignation document — the two callers own that differently (the
 * manual path has the doc in hand and also records the exit interview; the sweep looks
 * one up if it exists at all).
 *
 * Also seeds the Draft Full & Final Settlement for the employee (non-fatal — a calc
 * failure must never block relief itself; F&F can always be regenerated manually
 * afterward). See utils/ffsEngine.js and Docs/FFS_KEKA_PARITY_BUILD.md.
 *
 * @param {Object} p
 * @param {ObjectId|string} p.employeeID
 * @param {Date}   p.relievingDate
 * @param {string} [p.reason]        separation reason; decides the final status
 * @param {string} [p.separationStatus] explicit override when the reason is unknown
 * @param {ObjectId|string} [p.resignationID] when known, auto-generates the F&F draft
 * @returns {Promise<{separationStatus:string}>}
 */
export const applyRelieveSideEffects = async ({ employeeID, relievingDate, reason, separationStatus, resignationID = null }) => {
    const finalStatus = separationStatus || finalSeparationStatusFor(reason)

    // The employee record itself. `relievingDate` is written unconditionally here because
    // both callers have already decided what it should be.
    await Employee.findByIdAndUpdate(employeeID, {
        separationStatus: finalStatus,
        relievingDate,
        status: 'Inactive',
        // Tracking an ex-employee's location is a privacy problem, not just a stale flag.
        liveTrackingEnabled: false,
        allowedLocationIDs: [],
        // Every already-issued token (up to 7 days old) carries the tokenVersion that was
        // current at login — bumping it here invalidates all of them at once, immediately,
        // regardless of which of this function's callers relieved the employee.
        $inc: { tokenVersion: 1 },
    })

    // Pending approvals — left open, these sit in managers' queues forever and can still
    // be approved for someone who has left.
    await Promise.all([
        Leave.updateMany(
            { employee: employeeID, status: 'Pending' },
            { status: 'Rejected', remark: CANCEL_NOTE },
        ),
        WFHODRequest.updateMany(
            { employee: employeeID, status: 'Pending' },
            { status: 'Rejected', remark: CANCEL_NOTE },
        ),
        RegularizationRequest.updateMany(
            { employee: employeeID, status: 'Pending' },
            { status: 'Rejected', remark: CANCEL_NOTE },
        ),
        CompOffRequest.updateMany(
            { employee: employeeID, status: 'Pending' },
            { status: 'Rejected', remark: CANCEL_NOTE },
        ),
        // Both directions: the leaver may be the requester OR the person asked to swap.
        ShiftSwapRequest.updateMany(
            { requestedBy: employeeID, status: { $in: ['Pending', 'PeerApproved'] } },
            { status: 'Rejected', approverRemark: CANCEL_NOTE },
        ),
        ShiftSwapRequest.updateMany(
            { swapWithEmployee: employeeID, peerStatus: 'Pending' },
            { peerStatus: 'Rejected', peerRemark: CANCEL_NOTE },
        ),
        // Deputations live in their own collection (docs/DEPUTATION.md §4.1); the embedded
        // array on Employee is deprecated and read-only. Leaving one Active keeps resolving
        // the payroll organization for someone who has left.
        Deputation.updateMany(
            { employee: employeeID, status: 'Active' },
            { $set: { status: 'Completed', endDate: relievingDate, actualEndDate: relievingDate } },
        ),
        Appraisal.updateMany(
            { employeeID, status: { $in: ['Draft', 'Self-Pending', 'Manager-Pending', 'HR-Pending'] } },
            { status: 'Rejected', rejectionReason: CANCEL_NOTE, rejectedAt: new Date() },
        ),
        EmployeeShift.updateMany(
            { employeeID, isActive: true },
            { isActive: false, effectiveTo: relievingDate },
        ),
    ])

    // Auto-draft the F&F settlement the instant the employee is relieved, on either path
    // (manual button or the nightly sweep) — zero clicks for HR in the common case. Dynamic
    // import + broad catch: ffsEngine failing (e.g. a tax-config problem) must never block
    // relief itself, and the draft can always be generated manually afterward.
    if (resignationID) {
        try {
            const { calculateAndSaveFFS } = await import('./ffsEngine.js')
            await calculateAndSaveFFS(resignationID)
        } catch (_) { /* non-fatal — see comment above */ }
    }

    return { separationStatus: finalStatus }
}

export default { applyRelieveSideEffects, finalSeparationStatusFor }
