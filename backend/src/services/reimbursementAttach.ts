import { prisma } from '../utils/prisma'

// Approved reimbursements with no cycle are auto-attached to the next payroll run.
// Only items approved on/after this date are picked (avoids sweeping legacy rows).
export const AUTO_ATTACH_FROM = new Date('2026-12-01T00:00:00+05:30')

export const unassignedReimbWhere = (employeeId?: string) => ({
  ...(employeeId ? { employeeId } : {}),
  cycleId:    null,
  status:     'APPROVED' as const,
  approvedAt: { gte: AUTO_ATTACH_FROM },
})

export async function attachUnassignedReimbursements(cycleId: string): Promise<number> {
  const r = await prisma.reimbursement.updateMany({
    where: unassignedReimbWhere(),
    data:  { cycleId },
  })
  return r.count
}
