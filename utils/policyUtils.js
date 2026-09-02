import { Policy } from '../models/Policy.model.js'
import { PolicyAcknowledgment } from '../models/PolicyAcknowledgment.model.js'

/**
 * Assigns all currently active, acknowledgment-required policies to a new employee.
 * Called fire-and-forget after every Employee.create so new joiners are never
 * invisible to compliance reports.
 *
 * @param {Object} employee - Mongoose Employee document (must have _id, department, designation, employmentType, organizationID)
 */
export const assignPoliciesForNewEmployee = (employee) => {
    setImmediate(async () => {
        try {
            const { _id: employeeId, department, designation, employmentType, organizationID } = employee

            if (!organizationID) return

            // Find all active policies that require acknowledgment
            const activePolicies = await Policy.find({
                organizationID,
                status: 'active',
                isAcknowledgmentRequired: true
            }).select('_id version applicableTo')

            if (activePolicies.length === 0) return

            // Filter to only policies that apply to this employee
            const applicablePolicies = activePolicies.filter(policy => {
                const { scope, ids, employmentTypes } = policy.applicableTo

                if (scope === 'all') return true

                if (scope === 'department') {
                    return department && ids.some(id => id.equals(department))
                }

                if (scope === 'designation') {
                    return designation && ids.some(id => id.equals(designation))
                }

                if (scope === 'employment_type') {
                    return employmentType && employmentTypes.includes(employmentType)
                }

                return false
            })

            if (applicablePolicies.length === 0) return

            // Get the current max cycle per policy to place the new employee in the right cycle
            const policyIds = applicablePolicies.map(p => p._id)

            const cycleAgg = await PolicyAcknowledgment.aggregate([
                { $match: { policy: { $in: policyIds } } },
                { $group: { _id: '$policy', maxCycle: { $max: '$cycle' } } }
            ])

            const cycleByCycleMap = {}
            for (const row of cycleAgg) {
                cycleByCycleMap[row._id.toString()] = row.maxCycle
            }

            const ackDocs = applicablePolicies.map(policy => ({
                policy: policy._id,
                employee: employeeId,
                version: policy.version,
                cycle: cycleByCycleMap[policy._id.toString()] || 1,
                status: 'pending',
                organizationID
            }))

            // ordered: false — silently skip any that already exist (duplicate key)
            await PolicyAcknowledgment.insertMany(ackDocs, { ordered: false }).catch(() => {})

        } catch (error) {
            console.error('[policyUtils] assignPoliciesForNewEmployee error:', error.message)
        }
    })
}
