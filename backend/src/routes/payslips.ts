import { Router } from 'express'
import { authenticate, requireSuperAdmin } from '../middleware/auth'
import { prisma } from '../utils/prisma'
import { AppError } from '../middleware/errorHandler'
import { createAuditLog } from '../middleware/audit'
import { AuditAction } from '@prisma/client'
import { generateAndDeliverPayslips, emailSinglePayslip } from '../services/payslipService'
import { payslipSasUrl } from '../utils/payslipBlob'

export const payslipRouter = Router()
payslipRouter.use(authenticate)

// GET payslips for a specific employee (self-service + HR)
payslipRouter.get('/employee/:employeeId', async (req, res) => {
  if (req.user!.role === 'EMPLOYEE' && req.user!.id !== req.params.employeeId) {
    throw new AppError('Access denied', 403)
  }

  const payslips = await prisma.payslip.findMany({
    where: { employeeId: req.params.employeeId },
    include: {
      cycle: { select: { payrollMonth: true, status: true } },
    },
    orderBy: { createdAt: 'desc' },
  })

  // Stored pdfUrl signatures can go stale — always return a freshly signed URL
  const data = payslips.map(p => ({ ...p, pdfUrl: p.pdfKey ? payslipSasUrl(p.pdfKey) : p.pdfUrl }))
  res.json({ success: true, data })
})

// GET F&F settlement statement for a specific employee (self-service + HR)
// Separate from regular monthly payslips — the F&F settlement is a one-time
// terminal document, not tied to a PayrollCycle/PayrollEntry.
payslipRouter.get('/fnf-statement/:employeeId', async (req, res) => {
  if (req.user!.role === 'EMPLOYEE' && req.user!.id !== req.params.employeeId) {
    throw new AppError('Access denied', 403)
  }

  const settlement = await prisma.fnfSettlement.findUnique({
    where: { employeeId: req.params.employeeId },
    select: {
      id: true, pdfUrl: true, status: true, netPayable: true,
      resignationDate: true, lastWorkingDay: true, approvedAt: true, createdAt: true,
    },
  })

  // Employees only see it once HR has approved (finalized) the settlement —
  // an INITIATED settlement is still editable (TDS/other deductions) and
  // shouldn't be shown as final to the employee.
  if (req.user!.role === 'EMPLOYEE' && settlement && !['APPROVED', 'SETTLED'].includes(settlement.status)) {
    return res.json({ success: true, data: null })
  }

  res.json({ success: true, data: settlement || null })
})

// GET single payslip
payslipRouter.get('/:id', async (req, res) => {
  const payslip = await prisma.payslip.findUnique({
    where: { id: req.params.id },
    include: { employee: true, cycle: true },
  })
  if (!payslip) throw new AppError('Payslip not found', 404)

  if (req.user!.role === 'EMPLOYEE' && req.user!.id !== payslip.employeeId) {
    throw new AppError('Access denied', 403)
  }

  res.json({ success: true, data: { ...payslip, pdfUrl: payslip.pdfKey ? payslipSasUrl(payslip.pdfKey) : payslip.pdfUrl } })
})

// GET fresh preview (SAS) URL for a payslip
payslipRouter.get('/:id/preview-url', async (req, res) => {
  const payslip = await prisma.payslip.findUnique({
    where: { id: req.params.id },
    select: { employeeId: true, pdfKey: true, pdfUrl: true },
  })
  if (!payslip) throw new AppError('Payslip not found', 404)
  if (req.user!.role === 'EMPLOYEE' && req.user!.id !== payslip.employeeId) {
    throw new AppError('Access denied', 403)
  }
  if (!payslip.pdfKey) throw new AppError('PDF not yet generated', 400)

  const url = payslipSasUrl(payslip.pdfKey)
  res.json({ success: true, data: { url } })
})

// POST generate payslips for a cycle (no auto-email)
payslipRouter.post('/generate/:cycleId', requireSuperAdmin, async (req, res) => {
  const { cycleId } = req.params
  const { employeeIds } = req.body

  const cycle = await prisma.payrollCycle.findUnique({ where: { id: cycleId } })
  if (!cycle) throw new AppError('Payroll cycle not found', 404)

  if (!['CALCULATED', 'LOCKED', 'DISBURSED'].includes(cycle.status)) {
    throw new AppError('Payroll must be calculated before generating payslips', 400)
  }

  const result = await generateAndDeliverPayslips(cycleId, employeeIds)

  await createAuditLog({
    user: req.user!,
    action: AuditAction.PAYSLIP_GENERATE,
    recordId: cycleId,
    description: `Payslip generation for ${cycle.payrollMonth}: ${result.success} success, ${result.failed} failed`,
  })

  res.json({
    success: true,
    data: { cycleId, payrollMonth: cycle.payrollMonth, ...result },
  })
})

// POST regenerate single payslip
payslipRouter.post('/regenerate/:entryId', requireSuperAdmin, async (req, res) => {
  const entry = await prisma.payrollEntry.findUnique({ where: { id: req.params.entryId } })
  if (!entry) throw new AppError('Payroll entry not found', 404)

  const result = await generateAndDeliverPayslips(entry.cycleId, [entry.employeeId])

  res.json({
    success: true,
    data: result,
    message: result.failed > 0 ? 'Regeneration failed' : 'Payslip regenerated successfully',
  })
})

// POST email single payslip
payslipRouter.post('/email/:payslipId', requireSuperAdmin, async (req, res) => {
  const { payslipId } = req.params

  await emailSinglePayslip(payslipId)

  res.json({ success: true, message: 'Payslip emailed successfully' })
})

// POST email all payslips for a cycle
payslipRouter.post('/email-all/:cycleId', requireSuperAdmin, async (req, res) => {
  const { cycleId } = req.params

  const payslips = await prisma.payslip.findMany({
    where: { cycleId, status: 'GENERATED' },
    select: { id: true },
  })

  let success = 0
  let failed = 0
  const errors: { id: string; error: string }[] = []

  for (const ps of payslips) {
    try {
      await emailSinglePayslip(ps.id)
      success++
    } catch (err: any) {
      failed++
      errors.push({ id: ps.id, error: err.message })
    }
  }

  res.json({ success: true, data: { success, failed, errors } })
})
