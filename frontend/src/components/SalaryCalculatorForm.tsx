import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import api from '../services/api'
import { RotateCcw, AlertTriangle, Info } from 'lucide-react'
import { Rupee } from './ui'
import { computeSalary, esiCeil, ri, r2, pfCapFromConfig, DEFAULT_PF_RATE, DEFAULT_ESI_EMPLOYEE_RATE, DEFAULT_ESI_EMPLOYER_RATE, DEFAULT_ESI_THRESHOLD } from '../utils/salaryFormula'

export interface SalaryOutput {
  annualCtc:        number
  basicPercent:     number
  hraPercent:       number
  transportMonthly: number | null
  fbpMonthly:       number | null
  mediclaim:        number
  hasIncentive:     boolean
  incentivePercent: number
  hraOfBasic?:          boolean
  bonusAmountOverride?: number | null
  bonusPayoutOverride?: number | null
}

interface Components { basic: number; hra: number; transport: number; fbp: number; hyi: number }

interface Props {
  onChange: (val: SalaryOutput) => void
  initialValues?: Partial<SalaryOutput>
  showInstructions?: boolean
  /** Date the structure applies from (YYYY-MM-DD) — drives the PF wage ceiling */
  asOfDate?: string
}

const numOrNull = (v: string) => (v.trim() === '' || isNaN(Number(v)) ? null : Number(v))

export default function SalaryCalculatorForm({ onChange, initialValues, showInstructions = true, asOfDate }: Props) {
  const isNew = !((initialValues?.annualCtc ?? 0) > 0)
  const [ctc,          setCtc]          = useState(initialValues?.annualCtc        ?? 0)
  const [basicPct,     setBasicPct]     = useState(initialValues?.basicPercent      ?? 45)
  const [hraOfBasic,   setHraOfBasic]   = useState<boolean>(initialValues?.hraOfBasic ?? isNew)
  const [hraPct,       setHraPct]       = useState(initialValues?.hraPercent        ?? (isNew ? 40 : 35))
  const [bonusOverride, setBonusOverride] = useState<string>(initialValues?.bonusAmountOverride != null ? String(initialValues.bonusAmountOverride) : '')
  const [bonusPayout,   setBonusPayout]   = useState<string>(initialValues?.bonusPayoutOverride != null ? String(initialValues.bonusPayoutOverride) : '')
  const [hasIncentive, setHasIncentive] = useState(initialValues?.hasIncentive      ?? false)
  const [incentivePct, setIncentivePct] = useState(initialValues?.incentivePercent  ?? 12)
  const [mediclaim,    setMediclaim]    = useState(initialValues?.mediclaim          ?? 0)

  // Fetch ESI config
  const { data: sysConfig } = useQuery({
    queryKey: ['system-config'],
    queryFn: () => api.get('/api/config').then(r => r.data.data),
  })
  const esiEmployeeRate = Number(sysConfig?.ESI_EMPLOYEE_RATE ?? DEFAULT_ESI_EMPLOYEE_RATE)
  const esiEmployerRate = Number(sysConfig?.ESI_EMPLOYER_RATE ?? DEFAULT_ESI_EMPLOYER_RATE)
  const esiThreshold    = Number(sysConfig?.ESI_THRESHOLD     ?? DEFAULT_ESI_THRESHOLD)
  const pfCap           = pfCapFromConfig(sysConfig, asOfDate || new Date())

  function runCompute(c: number, bp: number, hp: number, ip: number, hi: boolean, m: number) {
    return computeSalary({
      ctc: c, basicPct: bp, hraPct: hp, incentivePct: ip, hasIncentive: hi, mediclaim: m,
      hraOfBasic, bonusAmountOverride: numOrNull(bonusOverride), pfCap,
      esiEmployeeRate, esiEmployerRate, esiThreshold,
    })
  }

  const [components,  setComponents]  = useState<Components>(() => {
    if ((initialValues?.annualCtc ?? 0) > 0) {
      const iv = initialValues!
      const c  = runCompute(iv.annualCtc!, iv.basicPercent ?? 45, iv.hraPercent ?? 35, iv.incentivePercent ?? 12, iv.hasIncentive ?? false, iv.mediclaim ?? 0)
      return { basic: c.basic, hra: c.hra, transport: c.transport, fbp: c.fbp, hyi: c.hyi }
    }
    return { basic: 0, hra: 0, transport: 0, fbp: 0, hyi: 0 }
  })
  const [grandTotal,  setGrandTotal]  = useState(() => {
    if ((initialValues?.annualCtc ?? 0) > 0) {
      const iv = initialValues!
      return runCompute(iv.annualCtc!, iv.basicPercent ?? 45, iv.hraPercent ?? 35, iv.incentivePercent ?? 12, iv.hasIncentive ?? false, iv.mediclaim ?? 0).grandTotal
    }
    return 0
  })
  const [initialized, setInitialized] = useState((initialValues?.annualCtc ?? 0) > 0)

  // Derived
  const employerPf    = Math.min(ri(components.basic * DEFAULT_PF_RATE), pfCap)
  const employeePf    = Math.min(ri(components.basic * DEFAULT_PF_RATE), pfCap)
  const bonusOverrideNum = numOrNull(bonusOverride)
  const annualBonus   = hasIncentive ? (bonusOverrideNum != null ? ri(bonusOverrideNum) : r2(ctc * incentivePct / 100)) : 0
  const allocated     = r2(components.basic + components.hra + components.transport + components.fbp + components.hyi)
  const remainder     = r2(grandTotal - allocated)
  const isOver        = remainder < -1
  const esiApplies    = initialized && components.basic > 0 && components.basic < esiThreshold
  const employeeEsi   = esiApplies ? esiCeil(components.basic * esiEmployeeRate) : 0
  const employerEsi   = esiApplies ? ri(components.basic * esiEmployerRate) : 0
  const totalCtcCheck = ctc
  const netEstimate   = r2(grandTotal - employeePf - employeeEsi)

  function emitChange() {
    onChange({
      annualCtc:        ctc,
      basicPercent:     basicPct,
      hraPercent:       hraPct,
      transportMonthly: null,
      fbpMonthly:       null,
      mediclaim,
      hasIncentive,
      incentivePercent: incentivePct,
      hraOfBasic,
      bonusAmountOverride: hasIncentive ? bonusOverrideNum : null,
      bonusPayoutOverride: hasIncentive ? numOrNull(bonusPayout) : null,
    })
  }

  function applyCtc() {
    if (ctc <= 0) return
    const c = runCompute(ctc, basicPct, hraPct, incentivePct, hasIncentive, mediclaim)
    setComponents({ basic: c.basic, hra: c.hra, transport: c.transport, fbp: c.fbp, hyi: c.hyi })
    setGrandTotal(c.grandTotal)
    setInitialized(true)
    emitChange()
  }

  function reset() {
    setComponents({ basic: 0, hra: 0, transport: 0, fbp: 0, hyi: 0 })
    setGrandTotal(0); setCtc(0); setInitialized(false)
  }

  const rows: { label: string; key: keyof Components }[] = [
    { label: 'Basic',          key: 'basic' },
    { label: 'HRA',            key: 'hra' },
    { label: 'Transportation', key: 'transport' },
    { label: 'FBP',            key: 'fbp' },
    { label: 'HYI',            key: 'hyi' },
  ]

  return (
    <div className="space-y-5">

      {showInstructions && (
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4">
          <div className="flex items-center gap-2 mb-2">
            <Info size={14} className="text-amber-600 flex-shrink-0"/>
            <p className="text-xs font-semibold text-amber-700 uppercase tracking-wide">Salary Formula (New ESIC)</p>
          </div>
          <ul className="space-y-1 text-xs text-amber-700 leading-relaxed">
            <li>&#8226; ESI applies when <strong>Basic &lt; &#8377;{esiThreshold.toLocaleString('en-IN')}</strong></li>
            <li>&#8226; Employer PF &amp; Employer ESI are <strong>inside CTC</strong></li>
            <li>&#8226; Employee PF &amp; Employee ESI are <strong>inside Gross</strong> (deducted)</li>
            <li>&#8226; Grand Monthly = (CTC &#8722; Mediclaim) &#247; 12 &#8722; Bonus/12 &#8722; Employer PF &#8722; Employer ESI</li>
            <li>&#8226; PF = 12% of Basic, max <strong>&#8377;{pfCap.toLocaleString('en-IN')}</strong>/mo{asOfDate ? ` (as of ${asOfDate})` : ''}</li>
            <li>&#8226; HRA = % of {hraOfBasic ? 'Basic' : 'CTC (legacy)'}</li>
            <li>&#8226; Transport = 2% of Gross, FBP = 2% of Gross, HYI = balancer</li>
          </ul>
        </div>
      )}

      {/* Config inputs */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div>
          <label className="label text-xs">Annual CTC (&#8377;) *</label>
          <input type="number" className="input text-sm" value={ctc || ''} onChange={e => setCtc(Number(e.target.value))} placeholder="e.g. 700000"/>
        </div>
        <div>
          <label className="label text-xs">Basic % of CTC</label>
          <div className="flex items-center gap-1">
            <input type="number" className="input text-sm w-20" value={basicPct} onChange={e => setBasicPct(Number(e.target.value))} min={1} max={80}/>
            <span className="text-sm text-slate-400">%</span>
          </div>
        </div>
        <div>
          <label className="label text-xs">HRA % of {hraOfBasic ? 'Basic' : 'CTC'}</label>
          <div className="flex items-center gap-1">
            <input type="number" className="input text-sm w-20" value={hraPct} onChange={e => setHraPct(Number(e.target.value))} min={1} max={100}/>
            <span className="text-sm text-slate-400">%</span>
            <select className="input text-xs w-28 ml-1" value={hraOfBasic ? 'BASIC' : 'CTC'}
              onChange={e => setHraOfBasic(e.target.value === 'BASIC')}>
              <option value="BASIC">of Basic</option>
              <option value="CTC">of CTC (legacy)</option>
            </select>
          </div>
        </div>
        <div>
          <label className="label text-xs">Mediclaim (Annual &#8377;)</label>
          <input type="number" className="input text-sm" value={mediclaim || ''} onChange={e => setMediclaim(Number(e.target.value))} placeholder="0"/>
        </div>
        <div className="flex items-end gap-3">
          <div>
            <label className="label text-xs">Annual Incentive</label>
            <div onClick={() => setHasIncentive(p => !p)}
              className={"w-10 h-5 rounded-full transition-colors cursor-pointer relative " + (hasIncentive ? 'bg-brand-600' : 'bg-slate-200')}>
              <span className={"absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform " + (hasIncentive ? 'translate-x-5' : 'translate-x-0.5')}/>
            </div>
          </div>
          {hasIncentive && (
            <div>
              <label className="label text-xs">Incentive %</label>
              <div className="flex items-center gap-1">
                <input type="number" className="input text-sm w-20" value={incentivePct} onChange={e => setIncentivePct(Number(e.target.value))} min={1} max={50}/>
                <span className="text-sm text-slate-400">%</span>
              </div>
            </div>
          )}
        </div>
        {hasIncentive && (
          <>
            <div>
              <label className="label text-xs">Bonus Override (Annual &#8377;)</label>
              <input type="number" className="input text-sm" value={bonusOverride} min={0}
                onChange={e => setBonusOverride(e.target.value)} placeholder={`blank = ${incentivePct}% of CTC`}/>
              <p className="text-[10px] text-slate-400 mt-0.5">Annualized. Used in breakup.</p>
            </div>
            <div>
              <label className="label text-xs">This FY Payout (March &#8377;)</label>
              <input type="number" className="input text-sm" value={bonusPayout} min={0}
                onChange={e => setBonusPayout(e.target.value)} placeholder="blank = annual bonus"/>
              <p className="text-[10px] text-slate-400 mt-0.5">Mid-year change only.</p>
            </div>
          </>
        )}
      </div>

      <div className="flex gap-3">
        <button type="button" onClick={applyCtc} disabled={ctc <= 0}
          className="btn btn-primary text-sm px-5 py-2 disabled:opacity-50 disabled:cursor-not-allowed">
          Generate Breakup
        </button>
        {initialized && (
          <button type="button" onClick={reset} className="flex items-center gap-2 text-sm text-slate-500 hover:text-slate-700 px-3 py-2 rounded-lg hover:bg-slate-100 transition-colors">
            <RotateCcw size={14}/> Reset
          </button>
        )}
      </div>

      {initialized && (
        <div className="bg-slate-50 border border-slate-200 rounded-2xl overflow-hidden">
          <div className="bg-slate-100 px-4 py-2.5 border-b border-slate-200 flex items-center justify-between">
            <p className="text-xs font-semibold text-slate-600 uppercase tracking-wide">Salary Breakup</p>
            {esiApplies ? (
              <span className="flex items-center gap-1 text-xs text-amber-600 font-medium">
                <AlertTriangle size={12}/> ESIC applicable
              </span>
            ) : (
              <span className="text-xs text-slate-400">ESIC not applicable</span>
            )}
          </div>
          <div className="p-4 space-y-3">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200">
                  <th className="text-left text-xs text-slate-500 pb-2 font-medium w-1/3">Component</th>
                  <th className="text-right text-xs text-slate-500 pb-2 font-medium">Monthly</th>
                  <th className="text-right text-xs text-slate-500 pb-2 font-medium">Annual</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ label, key }) => (
                  <tr key={key} className="border-b border-slate-100">
                    <td className="py-1.5 text-slate-700 font-medium text-sm">
                      {label}
                      {key === 'hyi' && <span className="ml-2 text-[10px] text-slate-400">balancer</span>}
                      {(key === 'transport' || key === 'fbp') && <span className="ml-2 text-[10px] text-slate-400">auto</span>}
                      {key === 'basic' && esiApplies && <span className="ml-2 text-[10px] text-amber-500 font-semibold">ESI base</span>}
                    </td>
                    <td className="py-1.5 text-right font-mono text-slate-700 text-sm">
                      <Rupee amount={components[key]}/>
                    </td>
                    <td className="py-1.5 text-right font-mono text-slate-500 text-sm">
                      <Rupee amount={ri(components[key] * 12)}/>
                    </td>
                  </tr>
                ))}
                <tr className="font-semibold">
                  <td className="py-2 text-slate-800">Gross Monthly</td>
                  <td className="py-2 text-right font-mono text-brand-700"><Rupee amount={grandTotal}/></td>
                  <td className="py-2 text-right font-mono text-slate-600"><Rupee amount={r2(grandTotal * 12)}/></td>
                </tr>

                {/* Employee PF/ESI — inside Gross */}
                <tr className="text-slate-500 text-xs">
                  <td className="py-1.5">
                    Employee PF (12% of Basic, max &#8377;{pfCap.toLocaleString('en-IN')})
                    <span className="ml-1 text-[10px] text-blue-600 font-medium">in Gross</span>
                  </td>
                  <td className="py-1.5 text-right font-mono"><Rupee amount={employeePf}/></td>
                  <td className="py-1.5 text-right font-mono"><Rupee amount={r2(employeePf * 12)}/></td>
                </tr>
                {esiApplies && (
                  <tr className="text-slate-500 text-xs">
                    <td className="py-1.5">
                      Employee ESI ({(esiEmployeeRate * 100).toFixed(2)}% of Basic)
                      <span className="ml-1 text-[10px] text-blue-600 font-medium">in Gross</span>
                    </td>
                    <td className="py-1.5 text-right font-mono"><Rupee amount={employeeEsi}/></td>
                    <td className="py-1.5 text-right font-mono"><Rupee amount={r2(employeeEsi * 12)}/></td>
                  </tr>
                )}

                {/* Employer PF/ESI — inside CTC */}
                <tr className="text-slate-500 text-xs">
                  <td className="py-1.5">
                    Employer PF (12% of Basic, max &#8377;{pfCap.toLocaleString('en-IN')})
                    <span className="ml-1 text-[10px] text-green-600 font-medium">in CTC</span>
                  </td>
                  <td className="py-1.5 text-right font-mono"><Rupee amount={employerPf}/></td>
                  <td className="py-1.5 text-right font-mono"><Rupee amount={r2(employerPf * 12)}/></td>
                </tr>
                {esiApplies && (
                  <tr className="text-slate-500 text-xs">
                    <td className="py-1.5">
                      Employer ESI ({(esiEmployerRate * 100).toFixed(2)}% of Basic)
                      <span className="ml-1 text-[10px] text-green-600 font-medium">in CTC</span>
                    </td>
                    <td className="py-1.5 text-right font-mono"><Rupee amount={employerEsi}/></td>
                    <td className="py-1.5 text-right font-mono"><Rupee amount={r2(employerEsi * 12)}/></td>
                  </tr>
                )}
                {mediclaim > 0 && (
                  <tr className="text-slate-500 text-xs">
                    <td className="py-1.5">Mediclaim</td>
                    <td className="py-1.5 text-right font-mono"><Rupee amount={r2(mediclaim / 12)}/></td>
                    <td className="py-1.5 text-right font-mono"><Rupee amount={mediclaim}/></td>
                  </tr>
                )}
                {hasIncentive && (
                  <tr className="text-amber-600 text-xs">
                    <td className="py-1.5">Annual Bonus ({bonusOverrideNum != null ? 'override' : `${incentivePct}%`}) — paid March{numOrNull(bonusPayout) != null ? ` · FY payout ₹${Number(bonusPayout).toLocaleString('en-IN')}` : ''}</td>
                    <td className="py-1.5 text-right font-mono"><Rupee amount={r2(annualBonus / 12)}/></td>
                    <td className="py-1.5 text-right font-mono"><Rupee amount={annualBonus}/></td>
                  </tr>
                )}

                <tr className="font-semibold border-t border-slate-200">
                  <td className="py-2 text-slate-700 text-xs">Total CTC (reconciled)</td>
                  <td className="py-2 text-right font-mono text-xs text-slate-500"><Rupee amount={ri(ctc / 12)}/></td>
                  <td className="py-2 text-right font-mono text-brand-700"><Rupee amount={ctc}/></td>
                </tr>
              </tbody>
            </table>

            {isOver && (
              <div className="flex items-center gap-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2 text-xs text-red-700">
                <AlertTriangle size={13}/>
                Components exceed gross by &#8377;{Math.abs(remainder).toLocaleString('en-IN')}. Reduce one or more components.
              </div>
            )}

            <div className="bg-red-50/50 border border-red-100 rounded-xl p-3">
              <p className="text-xs font-semibold text-red-600 uppercase tracking-wide mb-2">Employee Deductions</p>
              <div className="space-y-1 text-xs text-slate-600">
                <div className="flex justify-between">
                  <span>Employee PF (12% of Basic, max &#8377;{pfCap.toLocaleString('en-IN')})</span>
                  <span className="font-mono font-semibold"><Rupee amount={employeePf}/>/mo</span>
                </div>
                {esiApplies ? (
                  <div className="flex justify-between">
                    <span>Employee ESI ({(esiEmployeeRate * 100).toFixed(2)}% of Basic = <Rupee amount={components.basic}/>)</span>
                    <span className="font-mono font-semibold"><Rupee amount={employeeEsi}/>/mo</span>
                  </div>
                ) : initialized && (
                  <div className="flex justify-between text-slate-400">
                    <span>Employee ESI — not applicable (Basic &ge; &#8377;{esiThreshold.toLocaleString('en-IN')})</span>
                    <span>&#8377;0</span>
                  </div>
                )}
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3 pt-1">
              <div className="bg-brand-50 rounded-xl p-3 text-center">
                <p className="text-xs text-brand-500 mb-0.5">Total CTC</p>
                <Rupee amount={totalCtcCheck} className="font-bold text-brand-800 text-sm"/>
              </div>
              <div className="bg-red-50 rounded-xl p-3 text-center">
                <p className="text-xs text-red-500 mb-0.5">Total Deductions</p>
                <Rupee amount={r2(employeePf + employeeEsi)} className="font-bold text-red-700 text-sm"/>
              </div>
              <div className="bg-emerald-50 rounded-xl p-3 text-center">
                <p className="text-xs text-emerald-500 mb-0.5">Est. Net Take Home</p>
                <Rupee amount={netEstimate} className="font-bold text-emerald-800 text-sm"/>
              </div>
            </div>
            <p className="text-xs text-slate-400 text-center">PT, TDS, LOP deducted at payroll run</p>
          </div>
        </div>
      )}
    </div>
  )
}
