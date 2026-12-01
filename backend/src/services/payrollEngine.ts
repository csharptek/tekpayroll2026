import { prisma } from '../utils/prisma'

// ─── TYPES ───────────────────────────────────────────────────────────────────

export interface SalaryInput {
  annualCtc:       number
  basicPercent:    number   // default 45
  hraPercent:      number   // default 35
  transportMonthly: number | null  // null = use formula (4% of Basic)
  fbpMonthly:      number | null   // null = use formula (4% of Basic)
  mediclaim:       number   // annual
  hasIncentive:    boolean
  incentivePercent: number  // default 12
  bonusAmountOverride?: number | null  // annualized bonus ₹ (overrides CTC × incentivePercent)
  hraOfBasic?:      boolean   // true = hraPercent is % of Basic
}

export interface SalaryStructure {
  // Annual
  annualCtc:        number
  annualBonus:      number
  // Monthly components
  basicMonthly:     number
  hraMonthly:       number
  transportMonthly: number
  fbpMonthly:       number
  hyiMonthly:       number
  grandTotalMonthly: number
  // Computed annual equivalents
  basicAnnual:      number
  hraAnnual:        number
  // Employer contributions (outside CTC — informational)
  employerPfMonthly:  number
  employerPfAnnual:   number
  employerEsiMonthly: number  // 0 if ESI not applicable
  employerEsiAnnual:  number
  // ESI info
  esiBase:    number   // Gross - HYI
  esiApplies: boolean  // true if esiBase <= threshold
  // Employee deductions
  employeePfMonthly:  number
  employeeEsiMonthly: number  // 0 if ESI not applicable
}

export interface ProrationResult {
  totalDays:    number
  payableDays:  number
  isProrated:   boolean
  proratedGross: number
}

export interface DeductionResult {
  pf:                number
  esi:               number
  pt:                number
  tds:               number
  lop:               number
  incentiveRecovery: number
  loanDeduction:     number
  incentiveTds:      number
}

export interface PayrollCalculation {
  salary:         SalaryStructure
  proration:      ProrationResult
  isBonusMonth:   boolean
  annualBonus:    number
  reimbursements: number
  incentive:      number
  deductions:     DeductionResult
  netSalary:      number
}

export const INCENTIVE_TDS_PERCENT = 10

// ─── CONSTANTS ───────────────────────────────────────────────────────────────

const TRANSPORT_DEFAULT_PCT = 0.02 // 2% of Grand Monthly Total
const FBP_DEFAULT_PCT       = 0.02 // 2% of Grand Monthly Total
const BONUS_MONTH           = 3    // March

// ESI/PF defaults — overridden by SystemConfig at runtime
const DEFAULT_ESI_EMPLOYEE_RATE = 0.0075  // 0.75%
const DEFAULT_ESI_EMPLOYER_RATE = 0.0325  // 3.25%
const DEFAULT_ESI_THRESHOLD     = 21000   // ₹21,000 gross - HYI

// ─── PF CONFIG (date-aware wage ceiling) ─────────────────────────────────────
// Cap = PF_RATE × ceiling. Ceiling switches from PF_WAGE_CEILING_PREV to
// PF_WAGE_CEILING on PF_CEILING_EFFECTIVE_FROM (YYYY-MM-DD).

export interface PfConfig {
  rate:          number   // 0.12
  ceiling:       number   // new ceiling (25000)
  prevCeiling:   number   // old ceiling (15000)
  effectiveFrom: Date     // switch date
}

export const DEFAULT_PF_CONFIG: PfConfig = {
  rate:          0.12,
  ceiling:       25000,
  prevCeiling:   15000,
  effectiveFrom: new Date('2026-10-01T00:00:00Z'),
}

export async function getPfConfig(): Promise<PfConfig> {
  const rows = await prisma.systemConfig.findMany({
    where: { key: { in: ['PF_RATE', 'PF_WAGE_CEILING', 'PF_WAGE_CEILING_PREV', 'PF_CEILING_EFFECTIVE_FROM'] } },
  })
  const map = Object.fromEntries(rows.map(r => [r.key, r.value]))
  const num = (k: string, d: number) => {
    const v = Number(map[k]); return map[k] != null && map[k] !== '' && !isNaN(v) && v > 0 ? v : d
  }
  const effRaw = map['PF_CEILING_EFFECTIVE_FROM']
  const eff    = effRaw ? new Date(`${effRaw}T00:00:00Z`) : DEFAULT_PF_CONFIG.effectiveFrom
  return {
    rate:          num('PF_RATE', DEFAULT_PF_CONFIG.rate),
    ceiling:       num('PF_WAGE_CEILING', DEFAULT_PF_CONFIG.ceiling),
    prevCeiling:   num('PF_WAGE_CEILING_PREV', DEFAULT_PF_CONFIG.prevCeiling),
    effectiveFrom: isNaN(eff.getTime()) ? DEFAULT_PF_CONFIG.effectiveFrom : eff,
  }
}

/** Monthly PF cap (₹) applicable on a given date */
export function pfCapFor(date: Date, cfg: PfConfig = DEFAULT_PF_CONFIG): number {
  const ceiling = date.getTime() >= cfg.effectiveFrom.getTime() ? cfg.ceiling : cfg.prevCeiling
  return Math.round(ceiling * cfg.rate)
}

/** PF amount (₹/mo) on a basic, for a given date */
export function pfFor(basicMonthly: number, date: Date, cfg: PfConfig = DEFAULT_PF_CONFIG): number {
  return Math.min(Math.round(basicMonthly * cfg.rate), pfCapFor(date, cfg))
}

// ─── LOAD ESI CONFIG FROM DB ─────────────────────────────────────────────────

export async function getEsiConfig() {
  const rows = await prisma.systemConfig.findMany({
    where: { key: { in: ['ESI_EMPLOYEE_RATE', 'ESI_EMPLOYER_RATE', 'ESI_THRESHOLD'] } },
  })
  const map = Object.fromEntries(rows.map(r => [r.key, Number(r.value)]))
  return {
    employeeRate: map['ESI_EMPLOYEE_RATE'] ?? DEFAULT_ESI_EMPLOYEE_RATE,
    employerRate: map['ESI_EMPLOYER_RATE'] ?? DEFAULT_ESI_EMPLOYER_RATE,
    threshold:    map['ESI_THRESHOLD']     ?? DEFAULT_ESI_THRESHOLD,
  }
}

// ─── CORE SALARY CALCULATOR ──────────────────────────────────────────────────

export function computeSalaryStructure(
  input: SalaryInput,
  esiConfig = { employeeRate: DEFAULT_ESI_EMPLOYEE_RATE, employerRate: DEFAULT_ESI_EMPLOYER_RATE, threshold: DEFAULT_ESI_THRESHOLD },
  asOf: Date = new Date(),
  pfConfig: PfConfig = DEFAULT_PF_CONFIG
): SalaryStructure {
  const { annualCtc, basicPercent, hraPercent, mediclaim, hasIncentive, incentivePercent } = input

  const annualBonus      = hasIncentive
    ? (input.bonusAmountOverride != null ? ri(Number(input.bonusAmountOverride)) : ri(annualCtc * incentivePercent / 100))
    : 0
  const basicAnnual      = ri(annualCtc * basicPercent / 100)
  const basicMonthly     = ri(basicAnnual / 12)

  // ── NEW ESIC RULE: ESI applies when Basic < threshold ────────────────────
  const esiApplies = basicMonthly > 0 && basicMonthly < esiConfig.threshold

  // Employer PF (inside CTC, capped at rate × wage ceiling for asOf date)
  const employerPfInCtcMonthly = pfFor(basicMonthly, asOf, pfConfig)

  // Employer ESI (inside CTC, computed from Basic)
  const employerEsiInCtcMonthly = esiApplies ? ri(basicMonthly * esiConfig.employerRate) : 0
  const employerEsiInCtcAnnual  = employerEsiInCtcMonthly * 12

  // Grand Total = (CTC − Mediclaim) / 12 − Bonus/12 − Employer PF − Employer ESI
  const annualBonusMonthly = hasIncentive ? ri(annualBonus / 12) : 0
  const grandTotalMonthly = ri((annualCtc - mediclaim) / 12 - annualBonusMonthly - employerPfInCtcMonthly - employerEsiInCtcMonthly)

  // Employer PF — capped (same as amount inside CTC)
  const employerPfMonthly = employerPfInCtcMonthly
  const employerPfAnnual  = employerPfMonthly * 12

  const hraMonthly       = input.hraOfBasic
    ? ri(basicMonthly * hraPercent / 100)
    : ri(ri(annualCtc * hraPercent / 100) / 12)
  const hraAnnual        = hraMonthly * 12

  const transportMonthly = input.transportMonthly != null
    ? Math.round(input.transportMonthly)
    : ri(grandTotalMonthly * TRANSPORT_DEFAULT_PCT)

  const fbpMonthly = input.fbpMonthly != null
    ? Math.round(input.fbpMonthly)
    : ri(grandTotalMonthly * FBP_DEFAULT_PCT)

  const hyiMonthly = ri(grandTotalMonthly - basicMonthly - hraMonthly - transportMonthly - fbpMonthly)

  // Employee PF deduction — capped at rate × wage ceiling for asOf date
  const employeePfMonthly = pfFor(basicMonthly, asOf, pfConfig)

  // Employee ESI — base = Basic (new rule)
  const employeeEsiMonthly = esiApplies ? esiCeil(basicMonthly * esiConfig.employeeRate) : 0
  const employerEsiMonthly = employerEsiInCtcMonthly
  const employerEsiAnnual  = employerEsiInCtcAnnual
  const esiBase            = basicMonthly  // retained for backward compat; now represents ESI base = Basic

  return {
    annualCtc,
    annualBonus,
    basicMonthly,
    hraMonthly,
    transportMonthly,
    fbpMonthly,
    hyiMonthly,
    grandTotalMonthly,
    basicAnnual,
    hraAnnual,
    employerPfMonthly,
    employerPfAnnual,
    employerEsiMonthly,
    employerEsiAnnual,
    esiBase,
    esiApplies,
    employeePfMonthly,
    employeeEsiMonthly,
  }
}

// ─── PRORATION ───────────────────────────────────────────────────────────────

// Salary is paid for the calendar month (1st → last day) of the payroll month.
// The 26th–25th cycle is only the attendance/LOP cut-off. Payroll month is
// derived from cycleEnd (cycle 26 Oct–25 Nov → November).
export function payrollMonthBounds(cycleEnd: Date): { monthStart: Date; monthEnd: Date } {
  const e = dayOf(cycleEnd)
  const monthStart = new Date(Date.UTC(e.getUTCFullYear(), e.getUTCMonth(), 1))
  const monthEnd   = new Date(Date.UTC(e.getUTCFullYear(), e.getUTCMonth() + 1, 0))
  return { monthStart, monthEnd }
}

// Normalise to UTC midnight of nearest day (handles IST-midnight stored as 18:30Z)
export function dayOf(d: Date): Date {
  return new Date(Math.round(new Date(d).getTime() / 86400000) * 86400000)
}

export function computeProration(
  grandTotalMonthly: number,
  _cycleStart: Date,
  cycleEnd:   Date,
  joiningDate?:     Date | null,
  lastWorkingDay?:  Date | null
): ProrationResult {
  const { monthStart, monthEnd } = payrollMonthBounds(cycleEnd)
  const totalDays = daysBetween(monthStart, monthEnd)
  let from = monthStart
  let to   = monthEnd
  let isProrated = false

  if (joiningDate) {
    const j = dayOf(joiningDate)
    if (j > monthStart) { from = j; isProrated = true }
  }
  if (lastWorkingDay) {
    const l = dayOf(lastWorkingDay)
    if (l < monthEnd) { to = l; isProrated = true }
  }

  const payableDays = to < from ? 0 : daysBetween(from, to)
  const proratedGross = r2((grandTotalMonthly / totalDays) * payableDays)
  return { totalDays, payableDays, isProrated, proratedGross }
}

// ─── LOP ─────────────────────────────────────────────────────────────────────

export function computeLop(grandTotalMonthly: number, totalDays: number, lopDays: number): number {
  if (lopDays <= 0) return 0
  return r2((grandTotalMonthly / totalDays) * lopDays)
}

// ─── ESI ─────────────────────────────────────────────────────────────────────
// ESI is now computed inside computeSalaryStructure using esiBase = Gross - HYI
// This function kept for backward compat but delegates to salary structure
export function computeEsi(esiBase: number, employeeRate = DEFAULT_ESI_EMPLOYEE_RATE, threshold = DEFAULT_ESI_THRESHOLD): number {
  if (esiBase > threshold) return 0
  return r2(esiBase * employeeRate)
}

/** ESIC rounds contributions up to the next higher rupee */
export function esiCeil(amount: number): number {
  return Math.ceil(Math.round(amount * 100) / 100)
}

// ─── PROFESSIONAL TAX ────────────────────────────────────────────────────────

export async function computePt(grandTotalMonthly: number, state: string): Promise<number> {
  if (!state) return 0
  const slab = await prisma.ptSlab.findFirst({
    where: {
      state: { equals: state, mode: 'insensitive' },
      minSalary: { lte: grandTotalMonthly },
      OR: [{ maxSalary: null }, { maxSalary: { gte: grandTotalMonthly } }],
    },
    orderBy: { minSalary: 'desc' },
  })
  return slab ? Number(slab.ptAmount) : 0
}

// ─── LOAN DEDUCTION ──────────────────────────────────────────────────────────

/**
 * Returns loan deduction for a specific payroll month based on the schedule
 * (PENDING entries only). Paused/deducted entries are skipped.
 */
export async function computeLoanDeduction(employeeId: string, payrollMonth?: string): Promise<number> {
  if (!payrollMonth) {
    // Fallback for callers that don't pass month — legacy behaviour (flat EMI sum for ACTIVE loans)
    const loans = await prisma.loan.findMany({ where: { employeeId, status: 'ACTIVE' } })
    let total = 0
    for (const loan of loans) {
      total += Math.min(Number(loan.emiAmount), Number(loan.outstandingBalance))
    }
    return r2(total)
  }

  // Schedule-driven: sum PENDING entries for this month across all of the
  // employee's ACTIVE loans, capped at each loan's outstanding balance.
  const entries = await prisma.loanSchedule.findMany({
    where: {
      cycleMonth: payrollMonth,
      status:     'PENDING',
      loan:       { employeeId, status: 'ACTIVE' },
    },
    include: { loan: true },
  })

  let total = 0
  for (const e of entries) {
    total += Math.min(Number(e.plannedAmount), Number(e.loan.outstandingBalance))
  }
  return r2(total)
}

/**
 * Called after a payroll entry is committed — marks the month's schedule rows
 * as DEDUCTED, increments loan.totalRepaid, decrements outstandingBalance,
 * and auto-CLOSES the loan if balance hits zero.
 */
export async function applyLoanDeductionToSchedule(opts: {
  employeeId:   string
  payrollMonth: string
  entryId:      string
}): Promise<void> {
  const entries = await prisma.loanSchedule.findMany({
    where: {
      cycleMonth: opts.payrollMonth,
      status:     'PENDING',
      loan:       { employeeId: opts.employeeId, status: 'ACTIVE' },
    },
    include: { loan: true },
  })

  for (const e of entries) {
    const outstanding = Number(e.loan.outstandingBalance)
    if (outstanding <= 0) continue
    const applied = Math.min(Number(e.plannedAmount), outstanding)

    await prisma.$transaction(async (tx) => {
      await tx.loanSchedule.update({
        where: { id: e.id },
        data:  { status: 'DEDUCTED', actualAmount: applied },
      })
      const newOutstanding = Math.max(0, outstanding - applied)
      await tx.loan.update({
        where: { id: e.loanId },
        data: {
          totalRepaid:        { increment: applied },
          outstandingBalance: newOutstanding,
          ...(newOutstanding === 0 ? { status: 'CLOSED', closedAt: new Date(), closureNote: 'Auto-closed: fully repaid' } : {}),
        },
      })
      await tx.loanRepayment.create({
        data: {
          loanId:     e.loanId,
          entryId:    opts.entryId,
          amount:     applied,
          cycleMonth: opts.payrollMonth,
          paidOn:     new Date(),
        },
      })
    })
  }
}

// ─── IS BONUS MONTH (March = month 3) ────────────────────────────────────────

export function isBonusMonth(payrollMonth: string): boolean {
  // payrollMonth format: "2026-03"
  const month = parseInt(payrollMonth.split('-')[1])
  return month === BONUS_MONTH
}

// ─── SALARY REVISION LOOKUP ──────────────────────────────────────────────────
// Returns the salary input effective as of a given date.
// Queries SalaryStructureSnapshot (active) first — this is the source of truth set via the salary tab.
// Falls back to SalaryRevision → Employee fields for older employees without a snapshot.

export async function getSalaryInputForDate(
  employeeId: string,
  asOf: Date,
  skipSnapshot: boolean = false
): Promise<SalaryInput & { tdsMonthly: number; prebuiltSalary?: SalaryStructure }> {
  const emp = await prisma.employee.findUnique({ where: { id: employeeId } })
  if (!emp) throw new Error(`Employee ${employeeId} not found`)

  // ── 1. Prefer active SalaryStructureSnapshot (unless skipSnapshot) ─────────
  // First try a snapshot effective as of the cycle date (historical correctness).
  // If none qualifies (e.g. snapshot just regenerated with a later timestamp than
  // the cycle start), fall back to the single current active snapshot rather than
  // dropping to the stale SalaryRevision.
  let snapshot = skipSnapshot ? null : await prisma.salaryStructureSnapshot.findFirst({
    where: {
      employeeId,
      isActive: true,
      effectiveDate: { lte: asOf },
    },
    orderBy: { effectiveDate: 'desc' },
  })

  if (!skipSnapshot && !snapshot) {
    snapshot = await prisma.salaryStructureSnapshot.findFirst({
      where: { employeeId, isActive: true },
      orderBy: { effectiveDate: 'desc' },
    })
  }

  if (snapshot) {
    const annualCtc         = Number(snapshot.annualCtc)
    const basicMonthly      = Number(snapshot.basicMonthly)
    const hraMonthly        = Number(snapshot.hraMonthly)
    const transportMonthly  = Number(snapshot.transportMonthly)
    const fbpMonthly        = Number(snapshot.fbpMonthly)
    const hyiMonthly        = Number(snapshot.hyiMonthly)
    const grandTotalMonthly = Number(snapshot.grandTotalMonthly)
    const mediclaim         = Number(snapshot.mediclaim)
    const hasIncentive      = Boolean(snapshot.hasIncentive)
    const annualBonus       = Number(snapshot.annualBonus)
    const esiApplies        = Boolean(snapshot.esiApplies)

    // Read ALL deductions directly from snapshot — no recomputation
    const employeePfMonthly  = Number(snapshot.employeePfMonthly)
    const employerPfMonthly  = Number(snapshot.employerPfMonthly)
    const employerPfAnnual   = employerPfMonthly * 12
    const employeeEsiMonthly = Number(snapshot.employeeEsiMonthly)
    const employerEsiMonthly = Number(snapshot.employerEsiMonthly)
    const employerEsiAnnual  = employerEsiMonthly * 12
    const tdsMonthly         = Number(snapshot.tdsMonthly)

    // Build SalaryStructure directly from snapshot — zero recomputation
    const prebuiltSalary: SalaryStructure & { ptMonthly: number } = {
      annualCtc,
      annualBonus,
      basicMonthly,
      hraMonthly,
      transportMonthly,
      fbpMonthly,
      hyiMonthly,
      grandTotalMonthly,
      basicAnnual:       basicMonthly * 12,
      hraAnnual:         hraMonthly * 12,
      employerPfMonthly,
      employerPfAnnual,
      employerEsiMonthly,
      employerEsiAnnual,
      esiBase:           basicMonthly,
      esiApplies,
      employeePfMonthly,
      employeeEsiMonthly,
      ptMonthly:         Number(snapshot.ptMonthly),
    }

    // Also return a valid SalaryInput for callers that need it
    const annualBasic      = basicMonthly * 12
    const basicPercent     = annualCtc > 0 ? (annualBasic / annualCtc) * 100 : 45
    const hraPercent       = annualBasic > 0 ? (hraMonthly * 12 / annualBasic) * 100 : 35
    const incentivePercent = annualCtc > 0 && hasIncentive ? (annualBonus / annualCtc) * 100 : 12

    return {
      annualCtc,
      basicPercent,
      hraPercent,
      hraOfBasic:          true,
      bonusAmountOverride: hasIncentive ? annualBonus : null,
      transportMonthly,
      fbpMonthly,
      mediclaim,
      hasIncentive,
      incentivePercent,
      tdsMonthly,
      prebuiltSalary,
    }
  }

  // ── 2. Fallback: SalaryRevision + Employee fields ─────────────────────────
  const revision = await prisma.salaryRevision.findFirst({
    where: {
      employeeId,
      effectiveFrom: { lte: asOf },
    },
    orderBy: { effectiveFrom: 'desc' },
  })

  const base = {
    annualCtc:        Number(emp.annualCtc),
    basicPercent:     Number((emp as any).basicPercent    ?? 45),
    hraPercent:       Number((emp as any).hraPercent      ?? 35),
    transportMonthly: (emp as any).transportMonthly != null ? Number((emp as any).transportMonthly) : null,
    fbpMonthly:       (emp as any).fbpMonthly       != null ? Number((emp as any).fbpMonthly)       : null,
    mediclaim:        Number((emp as any).mediclaim        ?? 0),
    hasIncentive:     Boolean((emp as any).hasIncentive),
    incentivePercent: Number((emp as any).incentivePercent ?? 12),
    bonusAmountOverride: (emp as any).bonusAmountOverride != null ? Number((emp as any).bonusAmountOverride) : null,
    hraOfBasic:       Boolean((emp as any).hraOfBasic),
    tdsMonthly:       Number((emp as any).tdsMonthly       ?? 0),
  }

  // skipSnapshot (snapshot regen) → read pure Employee record, ignore revision override.
  // Employee.annualCtc is always written on every CTC change, so it is the current truth.
  if (!revision || skipSnapshot) return base

  return {
    ...base,
    annualCtc: Number(revision.newCtc),
  }
}

// ─── HYI HALF-YEAR SLAB HELPERS ──────────────────────────────────────────────
// Slabs: Jan–Jun (0) and Jul–Dec (1)

export function getHyiSlab(month: number): 0 | 1 {
  return month <= 5 ? 0 : 1  // month is 0-indexed (Date.getMonth())
}

// Returns true if HYI should be suppressed for this payroll month.
// Suppressed when: employee is ON_NOTICE and LWD falls within the same half-year slab.
export function shouldSuppressHyi(
  employeeStatus: string,
  lastWorkingDay: Date | null | undefined,
  cycleStart: Date,
  resignationDate?: Date | null
): boolean {
  if (employeeStatus !== 'ON_NOTICE') return false

  // Use resignationDate slab for suppression decision.
  // LWD can fall in the next slab (e.g. resign in June, LWD in July) —
  // but HYI should still be suppressed based on when the resignation happened.
  const referenceDate = resignationDate || lastWorkingDay
  if (!referenceDate) return false

  const cycleSlab = getHyiSlab(cycleStart.getMonth())
  const refSlab   = getHyiSlab(referenceDate.getMonth())
  const sameYear  = referenceDate.getFullYear() === cycleStart.getFullYear()

  // Suppress if resignation is in the same half-year slab as current cycle
  return sameYear && cycleSlab === refSlab
}

// ─── FULL CALCULATION ────────────────────────────────────────────────────────

export async function calculatePayrollForEmployee(params: {
  employeeId:      string
  salaryInput:     SalaryInput
  state:           string
  joiningDate:     Date
  lastWorkingDay?: Date | null
  resignationDate?: Date | null
  cycleStart:      Date
  cycleEnd:        Date
  payrollMonth:    string
  lopDays:         number
  tdsMonthly:      number
  reimbursements:  number
  incentive?:      number
  incentiveTds?:   number
  employeeStatus?: string
  esiConfig?: Awaited<ReturnType<typeof getEsiConfig>>
  pfConfig?:  PfConfig
  prebuiltSalary?: SalaryStructure
  isTrainee?:      boolean
  stipendMonthly?: number
}): Promise<PayrollCalculation> {

  const esiConfig  = params.esiConfig ?? await getEsiConfig()
  const incentive  = params.incentive ?? 0
  const incentiveTds = params.incentiveTds !== undefined
    ? params.incentiveTds
    : r2(incentive * INCENTIVE_TDS_PERCENT / 100)

  // ── TRAINEE: flat stipend, no CTC formula, no ESI/PF/PT ──────────────────
  if (params.isTrainee && params.stipendMonthly) {
    const stipend   = params.stipendMonthly
    const proration = computeProration(stipend, params.cycleStart, params.cycleEnd, params.joiningDate, params.lastWorkingDay)
    const lopAmount = computeLop(stipend, proration.totalDays, params.lopDays)
    const loanDeduction = await computeLoanDeduction(params.employeeId, params.payrollMonth)

    const deductions: DeductionResult = {
      pf: 0, esi: 0, pt: 0,
      tds:               params.tdsMonthly,
      lop:               lopAmount,
      incentiveRecovery: 0,
      loanDeduction,
      incentiveTds,
    }

    const totalDeductions = deductions.tds + deductions.lop + deductions.loanDeduction + deductions.incentiveTds
    const netSalary = r2(Math.max(0, proration.proratedGross + params.reimbursements + incentive - totalDeductions))

    // Build a minimal SalaryStructure so rest of system (payroll entry) works unchanged
    const traineeSalary: SalaryStructure = {
      annualCtc:          stipend * 12,
      annualBonus:        0,
      basicMonthly:       0,
      hraMonthly:         0,
      transportMonthly:   0,
      fbpMonthly:         0,
      hyiMonthly:         0,
      grandTotalMonthly:  stipend,
      basicAnnual:        0,
      hraAnnual:          0,
      employerPfMonthly:  0,
      employerPfAnnual:   0,
      employerEsiMonthly: 0,
      employerEsiAnnual:  0,
      esiBase:            0,
      esiApplies:         false,
      employeePfMonthly:  0,
      employeeEsiMonthly: 0,
    }

    return {
      salary:         traineeSalary,
      proration,
      isBonusMonth:   false,
      annualBonus:    0,
      reimbursements: params.reimbursements,
      incentive,
      deductions,
      netSalary,
    }
  }

  // Resolve salary input from revision history if not explicitly provided
  // Callers may pass salaryInput directly (legacy) or we derive it from revisions
  let salaryInput = params.salaryInput

  // HYI suppression: zero out hyiMonthly for ON_NOTICE employees — based on resignation slab
  const suppressHyi = shouldSuppressHyi(
    params.employeeStatus || 'ACTIVE',
    params.lastWorkingDay,
    params.cycleStart,
    params.resignationDate
  )

  const pfConfig = params.pfConfig ?? await getPfConfig()
  let salary: SalaryStructure
  if (params.prebuiltSalary) {
    // Use snapshot values directly — no recomputation
    salary = params.prebuiltSalary
  } else {
    salary = computeSalaryStructure(salaryInput, esiConfig, params.cycleEnd, pfConfig)
  }
  // On notice (same HYI slab): HYI and annual bonus not paid — gross drops by HYI
  if (suppressHyi && salary.hyiMonthly > 0) {
    salary = {
      ...salary,
      grandTotalMonthly: r2(salary.grandTotalMonthly - salary.hyiMonthly),
      hyiMonthly:  0,
      annualBonus: 0,
    } as SalaryStructure
  } else if (suppressHyi) {
    salary = { ...salary, annualBonus: 0 }
  }

  // March payout: FY payout override (e.g. mid-year PF absorption) replaces annualized bonus
  if (isBonusMonth(params.payrollMonth) && salary.annualBonus > 0) {
    const empBonus = await prisma.employee.findUnique({
      where:  { id: params.employeeId },
      select: { bonusPayoutOverride: true },
    })
    if (empBonus?.bonusPayoutOverride != null) {
      salary = { ...salary, annualBonus: ri(Number(empBonus.bonusPayoutOverride)) }
    }
  }

  const proration  = computeProration(
    salary.grandTotalMonthly,
    params.cycleStart,
    params.cycleEnd,
    params.joiningDate,
    params.lastWorkingDay
  )

  const lopAmount     = computeLop(salary.grandTotalMonthly, proration.totalDays, params.lopDays)
  const loanDeduction = await computeLoanDeduction(params.employeeId, params.payrollMonth)
  const bonusMonth    = isBonusMonth(params.payrollMonth)
  const annualBonus   = bonusMonth ? salary.annualBonus : 0

  // PF / ESI on EARNED basic (after joining/exit proration and LOP).
  // PF: 12% capped at the wage ceiling applicable for the cycle month.
  // ESI: applicable per structure; ESIC rounds contributions UP to the next rupee.
  const earnedRatio = proration.totalDays > 0
    ? Math.max(0, (proration.payableDays - Number(params.lopDays || 0)) / proration.totalDays)
    : 1
  const earnedBasic = r2(salary.basicMonthly * earnedRatio)
  const pf          = pfFor(earnedBasic, params.cycleEnd, pfConfig)
  const esiApplies  = salary.esiApplies || salary.employeeEsiMonthly > 0
  const esi         = esiApplies ? esiCeil(earnedBasic * esiConfig.employeeRate) : 0
  salary = {
    ...salary,
    employeePfMonthly:  pf,
    employerPfMonthly:  pf,
    employeeEsiMonthly: esi,
    employerEsiMonthly: esiApplies ? esiCeil(earnedBasic * esiConfig.employerRate) : 0,
  }
  const pt  = (params.prebuiltSalary as any)?.ptMonthly !== undefined
    ? (params.prebuiltSalary as any).ptMonthly
    : await computePt(salary.grandTotalMonthly, params.state)

  const deductions: DeductionResult = {
    pf,
    esi,
    pt,
    tds:               params.tdsMonthly,
    lop:               lopAmount,
    incentiveRecovery: 0,
    loanDeduction,
    incentiveTds,
  }

  // Net = proratedGross + annualBonus (if March) + reimbursements + incentive - all deductions
  const totalDeductions = deductions.pf + deductions.esi + deductions.pt +
    deductions.tds + deductions.lop + deductions.incentiveRecovery + deductions.loanDeduction +
    deductions.incentiveTds

  const netSalary = r2(Math.max(0,
    proration.proratedGross + annualBonus + params.reimbursements + incentive - totalDeductions
  ))

  return {
    salary,
    proration,
    isBonusMonth: bonusMonth,
    annualBonus,
    reimbursements: params.reimbursements,
    incentive,
    deductions,
    netSalary,
  }
}

// ─── PREVIEW BREAKDOWN (for UI — shows all components before saving) ──────────

export async function previewSalaryBreakdown(input: SalaryInput, asOf: Date = new Date()) {
  const [esiConfig, pfConfig] = await Promise.all([getEsiConfig(), getPfConfig()])
  const s = computeSalaryStructure(input, esiConfig, asOf, pfConfig)

  const components = [
    { label: 'Basic',          monthly: s.basicMonthly,     annual: s.basicAnnual,           editable: false },
    { label: 'HRA',            monthly: s.hraMonthly,       annual: s.hraAnnual,             editable: false },
    { label: 'Transportation', monthly: s.transportMonthly, annual: s.transportMonthly * 12, editable: true  },
    { label: 'FBP',            monthly: s.fbpMonthly,       annual: s.fbpMonthly * 12,       editable: true  },
    { label: 'HYI',            monthly: s.hyiMonthly,       annual: s.hyiMonthly * 12,       editable: false },
  ]

  return {
    components,
    grossMonthly:        s.grandTotalMonthly,
    annualBonus:         s.annualBonus,
    // Employer contributions (outside CTC — informational)
    employerPf:          s.employerPfAnnual,
    employerPfMonthly:   s.employerPfMonthly,
    employerEsiMonthly:  s.employerEsiMonthly,
    employerEsiAnnual:   s.employerEsiAnnual,
    // ESI info
    esiBase:             s.esiBase,
    esiApplies:          s.esiApplies,
    esiThreshold:        esiConfig.threshold,
    // Employee deductions
    employeePf:          s.employeePfMonthly,
    employeeEsi:         s.employeeEsiMonthly,
    totalCtc:            s.annualCtc,
    netEstimate:         r2(s.grandTotalMonthly - s.employeePfMonthly - s.employeeEsiMonthly),
  }
}

// ─── HELPERS ─────────────────────────────────────────────────────────────────

function daysBetween(start: Date, end: Date): number {
  return Math.round(Math.abs(end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) + 1
}

function r2(n: number): number {
  return Math.round(n * 100) / 100
}

function ri(n: number): number {
  return Math.round(n)  // round to whole rupee
}

export { r2 }
