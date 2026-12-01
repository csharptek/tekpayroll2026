import { prisma } from '../utils/prisma'
import { dayOf, payrollMonthBounds } from './payrollEngine'

// ─── PAYROLL ELIGIBILITY ─────────────────────────────────────────────────────
// Single source of truth for which employees a payroll cycle picks up.
// Excluded:
//   • SEPARATED / INACTIVE employees
//   • F&F already done (wizard COMPLETED, or settlement APPROVED / SETTLED)
//   • Last working day before the cycle starts

export async function getPayrollEligibleEmployees(cycleStart: Date, extraWhere: any = {}, cycleEnd?: Date) {
  const employees = await prisma.employee.findMany({
    where: { status: { in: ['ACTIVE', 'ON_NOTICE'] }, ...extraWhere },
    include: {
      fnfWizardSession: { select: { status: true } },
      fnfSettlement:    { select: { status: true } },
    },
    orderBy: { name: 'asc' },
  })
  const end = cycleEnd ?? defaultCycleEnd(cycleStart)
  const eligible = employees
    .filter(e => isPayrollEligible(e, cycleStart, end))
    .map(e => applyTraineeFirstMonth(e, end))
    .filter((e): e is NonNullable<typeof e> => e !== null)
  const converted = await getConvertedTraineesForCycle(cycleStart, cycleEnd, extraWhere)
  return [...eligible, ...converted].sort((a, b) => a.name.localeCompare(b.name))
}

// ─── TRAINEE FIRST MONTH (policy) ────────────────────────────────────────────
// Trainees are not paid for their first month. Stipend starts one month after
// joining. joiningDate is shifted in memory only, so proration starts there.
// Trainee whose paid start falls after cycle end is left out of the run.

function applyTraineeFirstMonth<T extends { isTrainee?: boolean | null; convertedToEmployeeId?: string | null; joiningDate: Date }>(emp: T, cycleEnd: Date): T | null {
  if (!emp.isTrainee || emp.convertedToEmployeeId || !emp.joiningDate) return emp
  const paidFrom = new Date(emp.joiningDate)
  paidFrom.setMonth(paidFrom.getMonth() + 1)
  if (dayOf(paidFrom) > payrollMonthBounds(new Date(cycleEnd)).monthEnd) return null
  return { ...emp, joiningDate: paidFrom }
}

// ─── CONVERTED TRAINEES ──────────────────────────────────────────────────────
// A trainee converted to employee mid-cycle has two records. The trainee
// record (INACTIVE) is paid stipend from cycle start up to the day before the
// employee joining date. lastWorkingDay is overridden in memory only.

function defaultCycleEnd(cycleStart: Date): Date {
  const d = new Date(cycleStart)
  d.setMonth(d.getMonth() + 1)
  d.setDate(d.getDate() - 1)
  return d
}

export async function getConvertedTraineesForCycle(cycleStart: Date, cycleEnd?: Date, extraWhere: any = {}) {
  const end = cycleEnd ?? defaultCycleEnd(cycleStart)
  const trainees = await prisma.employee.findMany({
    where: {
      ...extraWhere,
      isTrainee: true,
      excludeFromPayroll: false,
      convertedToEmployeeId: { not: null },
    },
    include: {
      fnfWizardSession: { select: { status: true } },
      fnfSettlement:    { select: { status: true } },
    },
  })
  if (trainees.length === 0) return []

  const targets = await prisma.employee.findMany({
    where:  { id: { in: trainees.map(t => t.convertedToEmployeeId as string) } },
    select: { id: true, joiningDate: true },
  })
  const joinMap = new Map<string, Date>(targets.map((t: any) => [t.id as string, t.joiningDate as Date]))

  const out: typeof trainees = []
  for (const t of trainees) {
    const join = joinMap.get(t.convertedToEmployeeId as string)
    if (!join) continue
    const j = dayOf(join as Date)
    const { monthStart, monthEnd } = payrollMonthBounds(new Date(end))
    // Employee must join after month start (trainee worked at least 1 day) and within the payroll month
    if (j <= monthStart || j > monthEnd) continue
    const lwd = new Date(j)
    lwd.setDate(lwd.getDate() - 1)
    out.push({ ...t, lastWorkingDay: lwd })
  }
  return out
}

// True if the trainee record was converted within this cycle (stipend stub — no payslip)
export async function isConvertedTraineeStub(emp: { isTrainee?: boolean | null; convertedToEmployeeId?: string | null }, cycleStart: Date, cycleEnd: Date): Promise<boolean> {
  if (!emp.isTrainee || !emp.convertedToEmployeeId) return false
  const target = await prisma.employee.findUnique({ where: { id: emp.convertedToEmployeeId }, select: { joiningDate: true } })
  if (!target?.joiningDate) return false
  const j = dayOf(target.joiningDate)
  const { monthStart, monthEnd } = payrollMonthBounds(new Date(cycleEnd))
  return j > monthStart && j <= monthEnd
}

export function isPayrollEligible(emp: any, cycleStart: Date, cycleEnd?: Date): boolean {
  if (!['ACTIVE', 'ON_NOTICE'].includes(emp.status)) return false
  if (emp.pfZeroWage) return false
  if (emp.excludeFromPayroll) return false
  if (emp.fnfWizardSession?.status === 'COMPLETED') return false
  if (emp.fnfSettlement && ['APPROVED', 'SETTLED'].includes(emp.fnfSettlement.status)) return false
  const monthStart = payrollMonthBounds(cycleEnd ?? defaultCycleEnd(cycleStart)).monthStart
  if (emp.lastWorkingDay && dayOf(emp.lastWorkingDay) < monthStart) return false
  if (emp.joiningDate && dayOf(emp.joiningDate) > payrollMonthBounds(cycleEnd ?? defaultCycleEnd(cycleStart)).monthEnd) return false
  return true
}

// ─── LEAVE → LOP SYNC ────────────────────────────────────────────────────────
// Leave LOP applied before a cycle exists used to land in an older open cycle.
// This rebuilds the floor from approved LOP leaves whose start date falls in
// the cycle range. Never lowers an existing (possibly manual) LOP entry.

export async function syncLeaveLopForCycle(cycle: { id: string; cycleStart: Date; cycleEnd: Date; status: string }) {
  if (!['DRAFT', 'CALCULATED'].includes(cycle.status)) return

  const end = new Date(cycle.cycleEnd)
  end.setHours(23, 59, 59, 999)

  const apps = await prisma.lvApplication.findMany({
    where: {
      status:    { in: ['APPROVED', 'AUTO_APPROVED'] },
      isLop:     true,
      startDate: { gte: cycle.cycleStart, lte: end },
    },
    select: { employeeId: true, lopDays: true },
  })

  const sums = new Map<string, number>()
  for (const a of apps) {
    sums.set(a.employeeId, (sums.get(a.employeeId) || 0) + Number(a.lopDays || 0))
  }

  for (const [employeeId, leaveLop] of sums) {
    if (leaveLop <= 0) continue
    const existing = await prisma.lopEntry.findUnique({
      where: { cycleId_employeeId: { cycleId: cycle.id, employeeId } },
    })
    if (existing && Number(existing.lopDays) >= leaveLop) continue
    await prisma.lopEntry.upsert({
      where:  { cycleId_employeeId: { cycleId: cycle.id, employeeId } },
      create: { cycleId: cycle.id, employeeId, lopDays: leaveLop },
      update: { lopDays: leaveLop },
    })
  }
}
