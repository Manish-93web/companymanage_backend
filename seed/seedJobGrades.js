import { JobGrade } from "../models/JobGrade.model.js"

// Seed default L1–L10 system job grades. Idempotent — safe to re-run.
// Invoke from boot or admin setup. System defaults are visible to all orgs.
export const seedSystemDefaultJobGrades = async () => {
    const defaults = [
        { name: "L1",  code: "L1",  level: 1,  description: "Entry-level / Associate" },
        { name: "L2",  code: "L2",  level: 2,  description: "Junior" },
        { name: "L3",  code: "L3",  level: 3,  description: "Mid-level" },
        { name: "L4",  code: "L4",  level: 4,  description: "Senior" },
        { name: "L5",  code: "L5",  level: 5,  description: "Lead / Specialist" },
        { name: "L6",  code: "L6",  level: 6,  description: "Manager" },
        { name: "L7",  code: "L7",  level: 7,  description: "Senior Manager" },
        { name: "L8",  code: "L8",  level: 8,  description: "Director" },
        { name: "L9",  code: "L9",  level: 9,  description: "VP" },
        { name: "L10", code: "L10", level: 10, description: "C-Suite" }
    ]

    let created = 0
    for (const g of defaults) {
        const exists = await JobGrade.findOne({ name: g.name, isSystemDefault: true })
        if (exists) continue
        await JobGrade.create({ ...g, isSystemDefault: true, organizationID: null })
        created++
    }
    return created
}
