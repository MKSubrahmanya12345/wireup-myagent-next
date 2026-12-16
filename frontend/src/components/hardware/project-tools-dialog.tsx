import { useCallback, useEffect, useRef, useState } from 'react'
import { BadgeCheck, CheckCircle2, Circle, ClipboardList, Download, ExternalLink, FileCode2, LoaderCircle, MessageSquare, RefreshCw, ShieldAlert, ShoppingCart, Sparkles, Volume2, X, XCircle } from 'lucide-react'
import { hardwareApi, hardwareDownloadUrl, type BuildGuide, type PricedBom, type ProofStatus } from '../../lib/hardware'
import { apiHeaders } from '../../lib/api-base'
import { askAgent, speak, speechSupported, stopSpeaking } from '../../lib/voice'
import './project-tools-dialog.css'

export type ProjectToolsTab = 'guide' | 'parts' | 'proof' | 'export'

const TABS: { id: ProjectToolsTab; label: string; icon: typeof ClipboardList }[] = [
  { id: 'guide', label: 'Build guide', icon: ClipboardList },
  { id: 'parts', label: 'Parts & cost', icon: ShoppingCart },
  { id: 'proof', label: 'Prove it', icon: BadgeCheck },
  { id: 'export', label: 'Export', icon: FileCode2 },
]

export const PROVE_IT_PROMPT = 'Prove this design works. Read the project and firmware, then write a closed-loop testbench that covers every input and output in the circuit (stimulate inputs, wait, assert pins / serial / peripheral state) and run it with run_testbench. If a step fails, explain why, fix the wiring or firmware, recompile and re-run until it passes. Finish with a one-paragraph summary of what was proven and what simulation cannot prove.'

function money(value: number) {
  return value.toLocaleString(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 2 })
}

function saveBlob(content: BlobPart, filename: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function slug(name: string) {
  return name.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 60) || 'wireup'
}

function timeAgo(iso: string) {
  const ms = Date.now() - new Date(iso).getTime()
  if (!Number.isFinite(ms)) return iso
  const minutes = Math.round(ms / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours} h ago`
  return new Date(iso).toLocaleDateString()
}

export function ProjectToolsDialog({ projectId, projectName, revision, initialTab = 'guide', onClose }: {
  projectId: string; projectName: string; revision: number; initialTab?: ProjectToolsTab; onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [tab, setTab] = useState<ProjectToolsTab>(initialTab)
  const [guide, setGuide] = useState<BuildGuide | null>(null)
  const [bom, setBom] = useState<PricedBom | null>(null)
  const [proof, setProof] = useState<ProofStatus | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [speaking, setSpeaking] = useState<string | null>(null)

  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => { stopSpeaking(); element?.close() }
  }, [])

  const load = useCallback(async (which: ProjectToolsTab) => {
    setError('')
    setLoading(true)
    try {
      if (which === 'guide') setGuide(await hardwareApi.buildGuide(projectId))
      else if (which === 'parts') setBom(await hardwareApi.pricedBom(projectId))
      else if (which === 'proof') setProof(await hardwareApi.proof(projectId))
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setLoading(false)
    }
  }, [projectId])

  // Reload when the tab or the project revision changes, so the guide and
  // cost follow agent edits while the dialog is open.
  useEffect(() => { void load(tab) }, [tab, revision, load])

  useEffect(() => {
    if (tab !== 'proof') return
    const refresh = () => void load('proof')
    window.addEventListener('wireup-project-updated', refresh)
    const timer = window.setInterval(refresh, 8000)
    return () => { window.removeEventListener('wireup-project-updated', refresh); window.clearInterval(timer) }
  }, [tab, load])

  async function toggleStep(stepId: string, done: boolean) {
    setGuide(previous => previous && {
      ...previous,
      completed: previous.completed + (done ? 1 : -1),
      phases: previous.phases.map(phase => ({ ...phase, steps: phase.steps.map(step => step.id === stepId ? { ...step, done } : step) })),
    })
    try { setGuide(await hardwareApi.setBuildStep(projectId, stepId, done)) } catch (reason) { setError((reason as Error).message); void load('guide') }
  }

  function readAloud(id: string, text: string) {
    if (speaking === id) { stopSpeaking(); setSpeaking(null); return }
    setSpeaking(id)
    speak(text, () => setSpeaking(current => current === id ? null : current))
  }

  async function downloadKicad() {
    setError('')
    try {
      const response = await fetch(hardwareDownloadUrl(`/projects/${encodeURIComponent(projectId)}/export/kicad`), { headers: apiHeaders() })
      if (!response.ok) throw new Error(`KiCad export failed (${response.status}).`)
      saveBlob(await response.text(), `${slug(projectName)}.net`, 'application/x-kicad-netlist')
    } catch (reason) { setError((reason as Error).message) }
  }

  function proveIt() {
    askAgent(projectId, PROVE_IT_PROMPT)
    onClose()
  }

  const latest = proof?.latest
  const percent = guide && guide.total ? Math.round((guide.completed / guide.total) * 100) : 0

  return <dialog ref={dialog} className="hw-tools-dialog" aria-label="Project tools" onCancel={onClose} onClose={onClose}>
    <header className="hw-tools-head">
      <div><strong>{projectName}</strong><span>Workbench</span></div>
      <nav role="tablist" aria-label="Project tools">
        {TABS.map(({ id, label, icon: Icon }) => <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}><Icon size={14} />{label}</button>)}
      </nav>
      <button className="hw-tools-close" aria-label="Close project tools" onClick={onClose}><X size={16} /></button>
    </header>
    {error && <p role="alert" className="hw-tools-error">{error}</p>}
    <div className="hw-tools-body">
      {loading && !guide && !bom && !proof && <p className="hw-tools-muted"><LoaderCircle size={14} className="hw-spin" /> Loading…</p>}

      {tab === 'guide' && guide && <section>
        <div className="hw-tools-progress">
          <div><b>{guide.completed}/{guide.total}</b> steps done on the {guide.board}</div>
          <div className="hw-tools-bar" aria-label={`${percent}% complete`}><i style={{ width: `${percent}%` }} /></div>
        </div>
        {guide.phases.map((phase, index) => <div key={phase.id} className="hw-tools-phase">
          <h3><span>{index + 1}</span>{phase.title}<small>{phase.steps.filter(step => step.done).length}/{phase.steps.length}</small></h3>
          <ol>
            {phase.steps.map(step => <li key={step.id} data-done={step.done} data-warn={step.warn || undefined}>
              <button className="hw-tools-check" aria-pressed={step.done} aria-label={step.done ? `Mark "${step.title}" not done` : `Mark "${step.title}" done`} onClick={() => void toggleStep(step.id, !step.done)}>
                {step.done ? <CheckCircle2 size={18} /> : step.warn ? <ShieldAlert size={18} /> : <Circle size={18} />}
              </button>
              <div><strong>{step.title}</strong><p>{step.detail}</p></div>
              <span className="hw-tools-step-actions">
                {speechSupported() && <button title="Read aloud" aria-label={`Read "${step.title}" aloud`} data-active={speaking === step.id} onClick={() => readAloud(step.id, `${step.title}. ${step.detail}`)}><Volume2 size={13} /></button>}
                <button title="Ask the agent about this step" aria-label={`Ask the agent about "${step.title}"`} onClick={() => { askAgent(projectId, `I'm on this build step: "${step.title}" — ${step.detail}\nExplain exactly how to do it on the real bench for this circuit, what can go wrong, and how to check it worked.`); onClose() }}><MessageSquare size={13} /></button>
              </span>
            </li>)}
          </ol>
        </div>)}
      </section>}

      {tab === 'parts' && bom && <section>
        <div className="hw-tools-total">
          <div><span>Estimated cost</span><b>{money(bom.total_usd)}</b><small>{bom.total_parts} parts. {bom.estimate_note}</small></div>
          <button onClick={() => saveBlob(bom.csv, `${slug(projectName)}-bom.csv`, 'text/csv')}><Download size={14} /> CSV</button>
        </div>
        <table className="hw-tools-table">
          <thead><tr><th>Part</th><th>Ref</th><th className="num">Qty</th><th className="num">Unit</th><th className="num">Line</th><th>Buy</th></tr></thead>
          <tbody>{bom.items.map(row => <tr key={`${row.part}-${row.value}`}>
            <td><strong>{row.part}</strong>{row.value && row.value !== 'Standard' && row.value !== row.type && <small>{row.value}</small>}</td>
            <td className="mono">{row.designators.join(' ') || '—'}</td>
            <td className="num">{row.quantity}</td>
            <td className="num" title={row.price_known ? 'Typical price' : 'No price data — generic estimate'}>{money(row.unit_usd)}{!row.price_known && '*'}</td>
            <td className="num">{money(row.line_usd)}</td>
            <td><div className="links">{row.suppliers.map(link => <a key={link.name} href={link.url} target="_blank" rel="noreferrer">{link.name}<ExternalLink size={10} /></a>)}</div></td>
          </tr>)}</tbody>
        </table>
      </section>}

      {tab === 'proof' && proof && <section>
        <div className="hw-tools-proof-hero" data-state={!latest ? 'none' : latest.verified && !proof.stale ? 'pass' : latest.verified ? 'stale' : 'fail'}>
          {!latest ? <Sparkles size={28} /> : latest.verified ? <BadgeCheck size={28} /> : <XCircle size={28} />}
          <div>
            <h3>{!latest ? 'Not proven yet' : latest.verified ? (proof.stale ? 'Passed — but the design changed since' : 'Proven in simulation') : 'Test failed'}</h3>
            <p>{!latest ? 'Let the agent write a closed-loop testbench for this circuit and run it on the real emulated board.'
              : `${latest.steps_passed}/${latest.steps_total} steps passed ${timeAgo(latest.ran_at)}${latest.firmware_revision ? `, firmware revision ${latest.firmware_revision}` : ''}`}</p>
          </div>
          <button className="hw-tools-primary" onClick={proveIt}><BadgeCheck size={15} />{latest ? 'Prove it again' : 'Prove it'}</button>
        </div>
        {latest && <>
          <ol className="hw-tools-proof-steps">
            {latest.steps.map((step, index) => <li key={index} data-ok={step.ok}>
              {step.ok ? <CheckCircle2 size={16} /> : <XCircle size={16} />}
              <div>
                <strong>{String(step.name ?? step.description ?? `Step ${index + 1}`)}</strong>
                {(step.assertions ?? []).map((assertion, i) => <p key={i} data-ok={assertion.ok}>
                  {assertion.ok ? '✓' : '✗'} {String(assertion.message ?? `${assertion.type ?? 'check'} ${assertion.pin ?? assertion.target ?? ''}`)}
                  {assertion.expected !== undefined && <span>, expected <code>{JSON.stringify(assertion.expected)}</code></span>}
                  {assertion.measured !== undefined && <span>, measured <code>{JSON.stringify(assertion.measured)}</code></span>}
                </p>)}
                {typeof step.serial_delta === 'string' && step.serial_delta.trim() && <pre>{step.serial_delta.trim().slice(0, 600)}</pre>}
              </div>
            </li>)}
          </ol>
          {latest.electrical_sanity && <p className="hw-tools-muted">Electrical check: {latest.electrical_sanity.errors} errors, {latest.electrical_sanity.warnings} warnings{latest.electrical_sanity.findings?.length ? ` — ${latest.electrical_sanity.findings.slice(0, 3).map(f => f.title ?? f.code).join('; ')}` : ''}</p>}
          {latest.remediation && <p className="hw-tools-muted">{latest.remediation}</p>}
          {latest.scope && <p className="hw-tools-scope">{latest.scope}</p>}
          <button className="hw-tools-secondary" onClick={() => saveBlob(JSON.stringify(latest, null, 2), `${slug(projectName)}-test-report.json`, 'application/json')}><Download size={13} /> Download report</button>
          {proof.history.length > 1 && <div className="hw-tools-history"><h4>History</h4>{proof.history.slice().reverse().map((run, index) => <span key={index} data-ok={run.verified}>{run.verified ? 'PASS' : 'FAIL'} {run.steps_passed}/{run.steps_total}, {timeAgo(run.ran_at)}</span>)}</div>}
        </>}
        <button className="hw-tools-refresh" onClick={() => void load('proof')} aria-label="Refresh test report"><RefreshCw size={12} /> Refresh</button>
      </section>}

      {tab === 'export' && <section className="hw-tools-export">
        <article>
          <FileCode2 size={22} />
          <div><h3>KiCad netlist (.net)</h3><p>Components, footprints and nets for KiCad 6+. In the PCB editor use <b>File → Import → Netlist</b>, then place the parts and route the board. Simple parts get standard footprints; boards and modules map to KiCad module footprints where available.</p></div>
          <button className="hw-tools-primary" onClick={() => void downloadKicad()}><Download size={14} /> Download</button>
        </article>
        <article>
          <ShoppingCart size={22} />
          <div><h3>Bill of materials (.csv)</h3><p>Every part with designators, quantity and estimated cost — paste it into a supplier cart.</p></div>
          <button className="hw-tools-secondary" onClick={() => { setTab('parts') }}>Open Parts &amp; cost</button>
        </article>
      </section>}
    </div>
  </dialog>
}
