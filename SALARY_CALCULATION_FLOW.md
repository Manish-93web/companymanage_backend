# Salary Calculation Flow — Digital BrandAI HRMS

> Last Updated: 2026-03-05  
> Covers: Single Calculate, Bulk Calculate, Salary Slip  

---

## 1. Entry Points

| API | Controller Function | Description |
|-----|-------------------|-------------|
| `POST /salary-calculation/calculate` | `HandleCalculateMonthlySalary` | Calculate for a single employee |
| `POST /salary-calculation/bulk-calculate` | `HandleBulkCalculateSalary` → `processBulkSalaryJob` | Calculate for all employees in the org |
| `GET /salary-calculation/salary-slip-data/:empId/:month/:year` | `HandleGetSalarySlipData` | Fetch formatted slip from saved record |

---

## 2. Data Inputs Required

Before calculation starts, the system needs:

| Data | Source |
|------|--------|
| `Salary` record (master) | `Salary` model — has `basicpay`, `bonuses`, `salarySets[]` |
| `SalarySet` configs | `SalarySet` model — defines each component's calc rules |
| `Attendance` records | `Attendance` model — actual check-in/out logs |
| `Leave` records (Approved) | `Leave` model — approved leaves for the month |
| `Holiday` records | `Holiday` model — public holidays for the org |
| `WorkingHours` config | `WorkingHours` model — shift start/end, weekly off days, OT settings |
| `Incentive` record | `Incentive` model — variable incentive for the month |
| `Loan` records (Approved) | `Loan` model — active EMIs with remaining balance |

---

## 3. Step-by-Step: Single Calculate (`HandleCalculateMonthlySalary`)

### Step 1 — Fetch Master Salary Record
```
latestSalary = Salary.findOne({ employee }) → sorted by createdAt DESC
```
Contains: `basicpay`, `bonuses`, `salarySets[]` (each item: `{ set: SalarySetId, value: masterAmount, amount: masterAmount }`)

---

### Step 2 — Determine Working Days

1. Fetch `WorkingHours` config for the org.
2. Call `calculateWorkingDaysWithShifts(employee, month, year, org, holidays, workingHoursConfig)`:
   - Iterates all days in the month.
   - A day is a **weekly off** ONLY if explicitly configured in `workingHoursConfig.weeklyOffDays` (e.g., `["Monday"]`). **No hardcoded Sunday fallback.**
   - A day is a **holiday** if found in the `holidays` array.
   - A day is a **working day** if it is neither a weekly off nor a holiday.
3. Returns: `totalWorkingDays`, `workingDates[]`, `weeklyOffs` count, `weeklyOffDates[]`.

---

### Step 3 — Determine Attendance & Absent Days

```
presentDays = attendance records where logs.length > 0
absentDates = workingDates NOT in presentDates AND NOT in approvedLeaveDates
absentDays = absentDates.length
```

---

### Step 4 — Proration Factor

```
totalDaysInMonth = calendar days in the month (28 for Feb)
totalPaidDays = max(0, totalDaysInMonth - absentDays)
prorationFactor = totalPaidDays / totalDaysInMonth
```

> **Example:** 4 absent days in Feb (28 days) → prorationFactor = 24/28 = 0.8571

---

### Step 5 — Fetch Variable Incentive

```
incentive = Incentive.findOne({ employee, month, year })
incentiveAmount = incentive?.amount || 0
```

---

### Step 6 — Salary Structure Engine (`calculateSalaryStructure`)

Called with:
```js
calculateSalaryStructure(
  latestSalary.salarySets,   // [{ set: id, value: masterAmount, amount: masterAmount }]
  salarySetConfigList,        // SalarySet config docs from DB
  { attendanceFactor: prorationFactor, incentiveAmount }
)
```

**Inside the engine (3 passes):**

#### PASS 1 — Flat Components (Earnings + Deductions)
- For each `SalarySet` config where `calcType === 'Flat'`:
  - `masterValue = idToInputVal.get(configId)` — from `salarySets[].value` (fallback to `amount`)
  - `amount = masterValue * prorationFactor`
  - Added to `basicPay` (if primary base) or `otherEarnings`

#### PASS 2 — Formula/Percentage Earnings
- For each non-Flat Earning config:
  - `baseValue = sum of already-evaluated base components`
  - If `includeIncentive = true` on the config → `baseValue += incentiveAmount`
  - `amount = (baseValue * percentage) / 100`
  - Condition check: if `condition.field === 'GrossSalary'`, compares against `currentGross` (running sum of all prior earnings + incentiveAmount)

#### PASS 3 — Formula/Percentage Deductions (e.g. ESI)
- Same as PASS 2 but for Deductions
- ESI example: `calcType=Formula, percentage=0.75, includeIncentive=true, condition: None, maxLimit: 21001`
  - `baseValue = Gross Earnings so far` (since no specific baseComponents set)
  - `amount = (baseValue * 0.75) / 100`, capped at 21001

**Returns:** `{ basicpay, bonuses, deductions, netpay, usedSets[] }`

---

### Step 7 — Loan EMI Deduction

```
activeLoans = Loan.find({ employee, status: 'Approved', remainingBalance > 0, startDate <= (year, month) })
loanPenaltyDeduction = sum of min(loan.emiAmount, loan.remainingBalance) per eligible loan
```

---

### Step 8 — Late Coming Penalty

```
latePenaltyType = workingHoursConfig.latePenaltyType (None | Half-Day | Full-Day)
lateDaysAllowed = workingHoursConfig.lateDaysAllowed
latePenaltyFreq = workingHoursConfig.latePenaltyFrequency

For each attendance record:
  - Find first check-in log
  - Compare with shift start + grace minutes
  - If late → lateDaysCount++

If lateDaysCount > lateDaysAllowed:
  penalizedDays = lateDaysCount - lateDaysAllowed
  occurrences = floor(penalizedDays / latePenaltyFreq)
  latePenaltyDeduction = occurrences * (netPay / totalDaysInMonth) * multiplier
```

---

### Step 9 — Overtime Pay

```
otEnabled = workingHoursConfig.otEnabled (org level)
effectiveOtEnabled = employee.ot_enabled → designation.ot_enabled → department.ot_enabled

For each attendance record:
  - Find last check-out
  - Compare with shift end time
  - potentialOT = (lastCheckOut - shiftEnd) in hours
  - If potentialOT * 60 > otGraceMinutes → eligible
  - OT pay = potentialOT * (perDaySalary / standardHours) * otMultiplier
```

---

### Step 10 — Weekly Off & Holiday Work Pay

```
woPolicy = employee.weeklyOffWorkPolicy or workingHoursConfig.weeklyOffWorkPolicy (None | Pay | Comp-Off)
hoPolicy = employee.holidayWorkPolicy or workingHoursConfig.holidayWorkPolicy

For each attendance record where employee actually worked:
  - If date is a WeeklyOff → weeklyOffWorkingDays++
    - If policy = Pay → weeklyOffWorkingPay += (netPay/totalDays) * multiplier
    - If policy = Comp-Off → employee.compOffBalance++
  - If date is a Holiday → same logic for holidayWorkingPay
```

---

### Step 11 — Final Assembly

```
calculatedGrossEarning = computedBasicPay + bonuses + incentiveAmount
calculatedTotalDeduction = structureDeductions + latePenaltyDeduction + loanPenaltyDeduction

finalPayableSalary = max(0,
  calculatedGrossEarning
  - calculatedTotalDeduction
  + totalOvertimePay
  + weeklyOffWorkingPay
  + holidayWorkingPay
)
```

**Visual deduction (for display column):**
```
deduction = latePenaltyDeduction + loanPenaltyDeduction + (perDaySalary * absentDays)
```
> Note: `perDaySalary` uses the **master** (full-month) salary, not the prorated value.

---

### Step 12 — Save to DB

Saves/updates `SalaryCalculation` record with all fields including:
- `salarySetsBreakdown[]` — component-wise prorated amounts
- `incentiveAmount`, `loanDeduction`, `finalPayableSalary`

---

## 4. Bulk Calculate — Key Differences

`processBulkSalaryJob` does the same steps but:
- **Fetches all data once** (attendance, leaves, loans, salary sets, incentives, shifts) for the whole org before the employee loop
- Uses `calculateWorkingDaysFromMaps` instead of `calculateWorkingDaysWithShifts` (same logic, uses pre-loaded maps)
- Uses `resolveShift(empId, date)` (sync, in-memory) instead of `getEmployeeShiftForDate` (async DB call)
- Calls the **same** `calculateSalaryStructure` engine

---

## 5. Salary Slip — `HandleGetSalarySlipData`

Does **NOT** recalculate. Reads the saved `SalaryCalculation` record and formats it:

- Reads `Salary.salarySets[]` (populated with SalarySet config) → reads `amount` field for each component
- Adds `incentiveAmount`, `overtimePay`, `weeklyOffWorkingPay`, `holidayWorkingPay` as additional earnings
- Adds `latePenaltyDeduction`, `loanDeduction` as additional deductions
- `correctionMode=with` → uses `finalPayableSalary` as net
- `correctionMode=without` → uses full (non-prorated) gross − deductions

---

## 6. Component Flow Summary

```
Salary Record (master)
  └── salarySets[]: { set: ID, value: masterAmount, amount: masterAmount }
          │
          ▼
    salaryEngine.js (calculateSalaryStructure)
          │
          ├── PASS 1: Flat components → prorated by attendanceFactor
          ├── PASS 2: Formula/% Earnings → based on evaluated base amounts
          └── PASS 3: Formula/% Deductions (ESI, etc.) → based on gross so far
          │
          ▼
    + incentiveAmount (from Incentive collection)
    - loanPenaltyDeduction (from Loan collection)
    - latePenaltyDeduction (from WorkingHours config + Attendance)
    + overtimePay (from Attendance + shift config)
    + weeklyOffWorkingPay / holidayWorkingPay (if policy = Pay)
          │
          ▼
    finalPayableSalary = Gross - Total Deductions + Extras
```

---

## 7. Known Issues (Under Investigation)

| Issue | Status |
|-------|--------|
| Some employees show Basic Pay / HRA / SA = 0 in bulk calc | 🔴 Active — Debug logs added, awaiting runtime trace |
| ESI being deducted for employees with salary > 21000 | 🟡 Related to above — if Gross is 0, ESI will be low and pass condition |
| Incentive was being double-counted in `finalPayableSalary` | ✅ Fixed |
| `prorationFactor` was undefined in bulk calc | ✅ Fixed |
| Weekly offs showing 8 instead of 4 in bulk calc | ✅ Fixed |
