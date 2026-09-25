// Shared aggregate builder for the Salary list pages (Admin + HR).
//
// Server-side pagination ships only one page of rows, but the Salaries UI still
// needs whole-set aggregates that a single page can't provide:
//   • status tab counts (All / Paid / Pending / Overdue)
//   • footer grand totals (Basic Pay, each dynamic component, Net Pay)
//   • the union of dynamic salary-component columns
//
// This computes all of that from a lean scan of the org/search-filtered set
// (no heavy employee populate), so the page stays correct as the user pages.

/**
 * The SalarySet fields a salary record's component lines must be populated with for the
 * DISPLAY paths — the Salaries list, the single-record read, and the Admin twin of each.
 *
 * One exported constant rather than the string repeated at each populate(), because these are
 * `select` allow-lists: a field missing here is not an error, it is an undefined that renders
 * as an empty cell or silently changes a UI branch. `baseType` decides whether the Update
 * dialog labels a component's input "%" or "₹" — populate it in two of the three places and
 * the third one mislabels rupees as a percentage, which is how a wrong number gets typed in.
 */
export const SALARY_LINE_DISPLAY_FIELDS = 'name type calcType baseType category isActive'

/**
 * Which line on a salary record is the Basic component.
 *
 * `category: 'Basic'` first — that is the field built to answer this, and it survives a rename.
 * The name match is the fallback for the components that predate anyone setting a category.
 *
 * Neither is a formality. The "Basic Pay" COLUMN used to fall back to `Salary.basicpay`, which
 * the engine defines as "the sum of Flat earnings" — so a structure built entirely from
 * '% of Total Salary' components has no Flat earnings and the column read ₹0 for every employee
 * on it. That is precisely the structure Phase 3 exists to support.
 */
const isBasicLine = (line) =>
    line?.set?.category === 'Basic' || /^basic\s*pay$/i.test(line?.set?.name || "")
// Normalize so a case/whitespace-variant duplicate SalarySet (e.g. "Basic Pay" vs "BASIC PAY")
// collapses into the same component/total instead of splitting across two rows.
const normalizeName = (name) => (name || "").trim().replace(/\s+/g, " ").toLowerCase()

/**
 * @param {Array} leanSalaries  Salary docs over the base (org + search) filter, selected as
 *                              `status basicpay bonuses netpay totalSalary ctcMonthly
 *                              ctcAnnual currency salarySets` with `salarySets.set` populated
 *                              to SALARY_LINE_DISPLAY_FIELDS (isBasicLine reads `.category`
 *                              off it), lean.
 * @param {string} statusFilter Active status tab ("" / "all" => no status filter).
 * @returns {{ counts, totals, components }}
 */
export const computeSalaryListMeta = (leanSalaries, statusFilter) => {
    const counts = { all: 0, Paid: 0, Pending: 0, Overdue: 0 }
    const componentsMap = new Map() // name -> type (union across ALL statuses, matches column behaviour)

    for (const sal of leanSalaries) {
        counts.all++
        if (counts[sal.status] != null) counts[sal.status]++
        for (const item of sal.salarySets || []) {
            const name = item.set?.name
            if (name && !isBasicLine(item) && !componentsMap.has(normalizeName(name))) componentsMap.set(normalizeName(name), { name, type: item.set.type })
        }
    }

    // Totals reflect the currently-viewed status subset (matches the visible footer).
    const activeStatus = statusFilter && statusFilter !== "all" ? statusFilter : null
    const forTotals = activeStatus ? leanSalaries.filter(s => s.status === activeStatus) : leanSalaries

    const totals = { basicpay: 0, netpay: 0, totalSalary: 0, ctcMonthly: 0, ctcAnnual: 0, components: {} }
    for (const sal of forTotals) {
        const basicSets = (sal.salarySets || []).filter(isBasicLine)
        totals.basicpay += basicSets.length
            ? basicSets.reduce((sum, it) => sum + (Number(it.amount) || 0), 0)
            : Number(sal.basicpay) || 0
        totals.netpay += Number(sal.netpay) || 0
        // Same fallback the row cell uses: stored totalSalary, else basic + bonuses.
        // Truthy, not `!= null` — a stored 0 means "no total was entered", which is the normal
        // state for a record built purely from component amounts. Testing for null instead
        // counted those rows as ₹0 in the footer while every row above it displayed its gross,
        // so the column never summed to its own contents.
        totals.totalSalary += Number(sal.totalSalary) > 0
            ? Number(sal.totalSalary)
            : (Number(sal.basicpay) || 0) + (Number(sal.bonuses) || 0)
        totals.ctcMonthly += Number(sal.ctcMonthly) || 0
        totals.ctcAnnual += Number(sal.ctcAnnual) || 0
        for (const item of sal.salarySets || []) {
            const name = item.set?.name
            if (name && !isBasicLine(item)) {
                const displayName = componentsMap.get(normalizeName(name))?.name || name
                totals.components[displayName] = (totals.components[displayName] || 0) + (Number(item.amount) || 0)
            }
        }
    }

    const components = Array.from(componentsMap.values())
    return { counts, totals, components }
}
