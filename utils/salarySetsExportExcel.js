import ExcelJS from "exceljs"
import { CATEGORY_LABELS, BASE_TYPE_LABELS } from "../config/enums.js"

const _fmtGeneratedOn = () => {
    const now = new Date()
    const date = now.toLocaleDateString('en-GB')                  // DD/MM/YYYY
    const time = now.toLocaleTimeString('en-US', { hour12: true }) // h:mm:ss AM/PM
    return `${date} ${time}`
}

// Organization sits first per the standing export standard (feedback_excel_export_standard),
// same convention buildEmployeesWorkbook follows. Order otherwise matches
// SalarySetsPage.jsx's handleExportSalarySets client-side fallback column-for-column.
const COLUMNS = [
    { header: 'Organization', key: 'organization', width: 28 },
    { header: 'Name', key: 'name', width: 28 },
    { header: 'Type', key: 'type', width: 14 },
    { header: 'Calculation Type', key: 'calcType', width: 16 },
    { header: 'Percentage Of', key: 'baseType', width: 18 },
    { header: 'Category', key: 'category', width: 18 },
    { header: 'Description', key: 'description', width: 32 },
    { header: 'Status', key: 'active', width: 12 },
]

/**
 * Server-side twin of DigitalBrandAI.Hrms.Frontend/src/pages/shared/SalarySetsPage.jsx's
 * handleExportSalarySets (Docs/EXCEL_EXPORT_HOW_IT_WORKS.md) — a flat directory sheet on the
 * generic exportToExcel shape (branding header, single blue-600 header row, no grouped
 * headers/totals — this is master/config data, not a money report, so §6's TOTAL-row
 * convention doesn't apply). Kept visually identical to the client-side fallback by hand
 * (separate repos, no shared build step): same branding block, same header-row styling, same
 * "Powered by DigitalBrandAI" footer, same borders on the data-table region only.
 *
 * @param {Array} salarySets - populated SalarySet docs (organizationID.name, name, type,
 *   calcType, baseType, category, description, isActive)
 * @param {string} orgName - branding header org name / filename source
 * @returns {ExcelJS.Workbook}
 */
export const buildSalarySetsWorkbook = ({ salarySets = [], orgName = "DigitalBrandAI HRMS" }) => {
    const workbook = new ExcelJS.Workbook()
    const worksheet = workbook.addWorksheet("Salary Sets")

    // Group-wide export (no specific org picked): sort by org so the sheet reads company by
    // company, then Earning-before-Deduction within each org — same order sortSets() gives the
    // on-screen table, minus the active-first tiebreak (irrelevant once Status is its own
    // visible column here).
    const typeRank = (t) => (t === "Earning" ? 0 : t === "Deduction" ? 1 : 2)
    const sorted = [...salarySets].sort((a, b) => {
        const orgA = a.organizationID?.name || ""
        const orgB = b.organizationID?.name || ""
        if (orgA !== orgB) return orgA.localeCompare(orgB)
        const typeDiff = typeRank(a.type) - typeRank(b.type)
        if (typeDiff !== 0) return typeDiff
        return (a.name || "").localeCompare(b.name || "")
    })

    worksheet.columns = COLUMNS.map(col => ({ key: col.key, width: col.width }))
    const colCount = COLUMNS.length

    // Branding header — Row 1 org name (bold 16, blue), Row 2 title/meta (italic 10, gray),
    // both left-aligned and merged across the table width.
    const brandRow = worksheet.addRow([orgName])
    brandRow.font = { bold: true, size: 16, color: { argb: 'FF1E3A8A' } }
    brandRow.alignment = { horizontal: 'left' }
    worksheet.mergeCells(brandRow.number, 1, brandRow.number, colCount)

    const metaRow = worksheet.addRow([`Detailed Salary Sets - ${orgName} | Generated on: ${_fmtGeneratedOn()}`])
    metaRow.font = { italic: true, size: 10, color: { argb: 'FF6B7280' } }
    metaRow.alignment = { horizontal: 'left' }
    worksheet.mergeCells(metaRow.number, 1, metaRow.number, colCount)

    worksheet.addRow([])

    const headerRow = worksheet.addRow(COLUMNS.map(col => col.header))
    headerRow.eachCell((cell) => {
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2563EB' } }
        cell.alignment = { horizontal: 'center' }
    })

    sorted.forEach((s) => {
        worksheet.addRow({
            organization: s.organizationID?.name || "N/A",
            name: s.name || "",
            type: s.type || "",
            calcType: s.calcType || "",
            // Blank for anything that is not a Percentage — the column has no meaning there,
            // and a stray "Components" against a Flat row reads as a real setting.
            baseType: s.calcType === 'Percentage' ? (BASE_TYPE_LABELS[s.baseType] || s.baseType || "") : "",
            category: CATEGORY_LABELS[s.category] || s.category || "",
            description: s.description || "",
            active: s.isActive ? "Active" : "Inactive",
        })
    })
    const lastDataRowNo = worksheet.rowCount

    worksheet.addRow([])
    const footerRow = worksheet.addRow(['Powered by DigitalBrandAI'])
    footerRow.font = { italic: true, size: 10, color: { argb: 'FF6B7280' } }
    footerRow.getCell(1).alignment = { horizontal: 'left' }

    // Borders only on the data-table region (header row → last data row).
    const headerRowNo = headerRow.number
    worksheet.eachRow((row, rowNumber) => {
        if (rowNumber >= headerRowNo && rowNumber <= lastDataRowNo) {
            row.eachCell((cell) => {
                cell.border = {
                    top: { style: 'thin' }, left: { style: 'thin' },
                    bottom: { style: 'thin' }, right: { style: 'thin' },
                }
            })
        }
    })

    return workbook
}
