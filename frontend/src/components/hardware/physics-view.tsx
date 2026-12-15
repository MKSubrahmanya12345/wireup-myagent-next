/**
 * The 3D bench: the project's physics world, co-simulated with its firmware
 * and electronics, with the instruments a builder needs beside it.
 */
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { Activity, AlertTriangle, Box, Camera, CheckCircle2, CircleDot, Crosshair, Hand, Layers, LoaderCircle, Pause, Play, RotateCcw, ShieldCheck, XCircle, Zap } from 'lucide-react'
import type { HardwareRuntime } from '../../hardware/runtime'
import type { HardwareProject } from '../../lib/hardware'
import type { CoSimulation, CoSimEvent, GoalResult } from '../../physics/cosim'
import { DEFAULT_OVERLAYS, WorldRenderer, type CameraPreset, type Overlays } from '../../physics/render'
import { TabIndicator } from '../ui/tab-indicator'
import './physics-view.css'

type Props = { runtime: HardwareRuntime | null; project: HardwareProject | null; running: boolean }
type DesignCheck = ReturnType<CoSimulation['designCheck']>

const SERIES_COLORS = ['#30d158', '#0a84ff', '#ff9f0a', '#bf5af2', '#ff453a', '#64d2ff', '#ffd60a', '#ac8e68']

export function PhysicsView({ runtime, project, running }: Props) {
  const host = useRef<HTMLDivElement>(null)
  const chart = useRef<HTMLCanvasElement>(null)
  const renderer = useRef<WorldRenderer | null>(null)
  const [sim, setSim] = useState<CoSimulation | null>(() => runtime?.getPhysics() ?? null)
  const [error, setError] = useState(() => runtime?.getPhysicsError() ?? null)
  const [tick, setTick] = useState(0)
  const [overlays, setOverlays] = useState<Overlays>(DEFAULT_OVERLAYS)
  const [freeRun, setFreeRun] = useState(false)
  const [pushMode, setPushMode] = useState(false)
  const [pushForce, setPushForce] = useState(2)
  const [hover, setHover] = useState<string | null>(null)
  const [checked, setChecked] = useState<{ sim: CoSimulation; result: DesignCheck } | null>(null)
  const [tab, setTab] = useState<'live' | 'goals' | 'check' | 'events'>('live')
  const [series, setSeries] = useState<'angle' | 'current' | 'rails'>('angle')

  // Follow the runtime's physics: rebuilt whenever the world or the wiring changes.
  useEffect(() => {
    if (!runtime) return
    const sync = () => {
      setSim(current => (current === runtime.getPhysics() ? current : runtime.getPhysics()))
      setError(runtime.getPhysicsError())
    }
    sync()
    if (project?.physics?.world_xml) void runtime.loadPhysics().catch(() => undefined)
    return runtime.onPhysics(sync)
  }, [runtime, project?.physics])

  // The renderer owns the canvas for as long as this world exists.
  useEffect(() => {
    if (!sim || !host.current) return
    const view = new WorldRenderer(host.current, sim)
    renderer.current = view
    view.setOverlays(overlays)
    let frame = 0
    const loop = () => { view.frame(); frame = requestAnimationFrame(loop) }
    frame = requestAnimationFrame(loop)
    return () => { cancelAnimationFrame(frame); view.dispose(); renderer.current = null }
    // overlays are applied by their own effect
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sim])

  useEffect(() => { renderer.current?.setOverlays(overlays) }, [overlays])
  useEffect(() => { runtime?.setPhysicsFreeRun(freeRun && !running) }, [runtime, freeRun, running])

  // Panels refresh at 5 Hz; the 3D view runs every frame.
  useEffect(() => {
    if (!sim) return
    const timer = setInterval(() => setTick(t => t + 1), 200)
    return () => clearInterval(timer)
  }, [sim])

  useEffect(() => { drawChart(chart.current, sim, series) }, [tick, sim, series])

  const live = useMemo(() => sim ? { actuators: sim.liveActuators(), sensors: sim.liveSensors(), rails: sim.power.summary(), goals: sim.evaluateGoals(), events: [...sim.getEvents()].reverse(), time: sim.time, brownout: sim.isBrownedOut } : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sim, tick])

  const onPointer = (event: ReactPointerEvent<HTMLDivElement>, kind: 'move' | 'down') => {
    const view = renderer.current
    if (!view || !sim || !pushMode) return
    const hit = view.pick(event.clientX, event.clientY)
    view.setHighlight(hit?.body ?? null)
    setHover(hit ? sim.world.names.body[hit.body] : null)
    if (kind === 'down' && hit) {
      event.preventDefault()
      event.stopPropagation()
      const d = hit.direction
      // Push horizontally, along the view direction.
      const h = Math.hypot(d.x, d.y) || 1
      sim.push(sim.world.names.body[hit.body], [d.x / h * pushForce, d.y / h * pushForce, 0], 0.1)
    }
  }

  if (!project) return <div className="phys-empty"><LoaderCircle className="phys-spin" size={22} /></div>
  if (!project.physics?.world_xml) return <EmptyWorld />
  if (error && !sim) return <WorldError message={error.message} problems={error.problems} />
  if (!sim || !live) return <div className="phys-empty"><LoaderCircle className="phys-spin" size={22} /><p>Loading the physics engine…</p></div>

  const check = checked?.sim === sim ? checked.result : null
  const toggle = (key: keyof Overlays) => setOverlays(o => ({ ...o, [key]: !o[key] }))
  const camera = (preset: CameraPreset) => renderer.current?.setCamera(preset)
  const goalsPassed = live.goals.filter(g => g.passed).length
  const problems = sim.wiringIssues.length + sim.warnings.length

  return (
    <div className="phys-root">
      <div className="phys-stage" ref={host} data-push={pushMode} onPointerMove={e => onPointer(e, 'move')} onPointerDownCapture={e => onPointer(e, 'down')} onPointerLeave={() => { renderer.current?.setHighlight(null); setHover(null) }}>
        <div className="phys-toolbar" role="toolbar" aria-label="3D view">
          <span className={`phys-clock${running ? ' is-running' : ''}${live.brownout ? ' is-brownout' : ''}`}>{live.brownout ? 'BROWN-OUT' : running ? '● Live' : freeRun ? '● Physics only' : '○ Paused'} · {live.time.toFixed(2)} s</span>
          {!running && <button onClick={() => setFreeRun(v => !v)} aria-pressed={freeRun} title="Run the world without firmware (motors limp)">{freeRun ? <Pause size={14} /> : <Play size={14} />}<span>{freeRun ? 'Pause' : 'Physics only'}</span></button>}
          <button onClick={() => runtime?.resetPhysics()} title="Put every body back where the world starts"><RotateCcw size={14} /><span>Reset world</span></button>
          <i />
          {(['iso', 'front', 'side', 'top'] as CameraPreset[]).map(p => <button key={p} onClick={() => camera(p)} title={`${p[0].toUpperCase() + p.slice(1)} view`}><Camera size={13} /><span>{p[0].toUpperCase() + p.slice(1)}</span></button>)}
          <i />
          <button aria-pressed={overlays.com} onClick={() => toggle('com')} title="Centre of mass of every body, projected to the floor"><CircleDot size={13} /><span>COM</span></button>
          <button aria-pressed={overlays.inertia} onClick={() => toggle('inertia')} title="Equivalent inertia boxes"><Box size={13} /><span>Inertia</span></button>
          <button aria-pressed={overlays.contacts} onClick={() => toggle('contacts')} title="Contact points and normal forces"><Zap size={13} /><span>Contacts</span></button>
          <button aria-pressed={overlays.sites} onClick={() => toggle('sites')} title="Sites: sensor mounts and goal zones"><Crosshair size={13} /><span>Sites</span></button>
          <button aria-pressed={overlays.labels} onClick={() => toggle('labels')} title="Live actuator labels"><Activity size={13} /><span>Labels</span></button>
          <button aria-pressed={overlays.wireframe} onClick={() => toggle('wireframe')} title="Wireframe"><Layers size={13} /><span>Wire</span></button>
          <i />
          <button aria-pressed={pushMode} onClick={() => setPushMode(v => !v)} title="Click a body to push it (disturbance test)"><Hand size={13} /><span>Push</span></button>
          {pushMode && <label className="phys-force">{pushForce.toFixed(1)} N<input type="range" min={0.2} max={20} step={0.2} value={pushForce} onChange={e => setPushForce(Number(e.target.value))} /></label>}
        </div>
        {pushMode && <div className="phys-hint">{hover ? `Click to push ${hover} with ${pushForce.toFixed(1)} N` : 'Hover a body, then click to push it'}</div>}
        {!running && !freeRun && <div className="phys-hint phys-hint-bottom">Press Run to power the circuit: the firmware drives this world in lockstep.</div>}
      </div>

      <aside className="phys-side" aria-label="Physics instruments">
        <header>
          <div><strong>{project.physics.world_xml.match(/<mujoco[^>]*model="([^"]+)"/)?.[1] ?? 'Physics world'}</strong><span>{sim.world.summary.total_mass_kg} kg · {sim.world.summary.counts.bodies} bodies · {sim.world.summary.counts.joints} joints</span></div>
          {problems > 0 && <span className="phys-badge is-warn" title="Wiring and model warnings"><AlertTriangle size={12} />{problems}</span>}
        </header>
        <nav className="phys-tabs" role="tablist"><TabIndicator />
          {(['live', 'goals', 'check', 'events'] as const).map(t => (
            <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>
              {t === 'live' ? 'Live' : t === 'goals' ? `Goals ${live.goals.length && live.time > 0 ? `${goalsPassed}/${live.goals.length}` : live.goals.length || ''}` : t === 'check' ? 'Design check' : `Events ${live.events.length || ''}`}
            </button>
          ))}
        </nav>

        {tab === 'live' && (
          <div className="phys-scroll">
            <section>
              <h4>Power rails</h4>
              {live.rails.map(r => (
                <div className="phys-rail" key={r.rail} title={r.label}>
                  <span>{r.label}</span>
                  <meter min={0} max={r.nominal_v} low={r.nominal_v * 0.8} optimum={r.nominal_v} value={r.voltage_v} />
                  <b className={r.voltage_v < r.nominal_v * 0.85 ? 'is-bad' : ''}>{r.voltage_v.toFixed(2)} V</b>
                  <em>{r.load_a.toFixed(2)} A{r.tripped ? ' · TRIPPED' : ''}</em>
                </div>
              ))}
            </section>
            {live.actuators.length > 0 && <section>
              <h4>Actuators</h4>
              <table className="phys-table"><tbody>
                {live.actuators.map(a => {
                  const r = a as Record<string, unknown>
                  return <tr key={String(r.component)}>
                    <th title={String(r.model)}>{String(r.component)}<small>{String(r.joint)}</small></th>
                    <td>{r.kind === 'servo' ? `${num(r.angle_deg, 0)}${r.unit} → ${r.target_deg === null ? '—' : num(r.target_deg, 0)}${r.unit}` : r.kind === 'dc_motor' ? `${num(r.speed_rpm, 0)} rpm · ${num(r.voltage_v, 1)} V` : `${num(r.angle_deg, 0)}° · ${r.steps} st`}</td>
                    <td>{num(r.torque_nm, 3)} N·m</td>
                    <td className={(r.stalled || r.shutdown || Number(r.skipped)) ? 'is-bad' : ''}>{num(Math.abs(Number(r.current_a)), 2)} A{r.stalled ? ' STALL' : r.shutdown ? ' OFF' : Number(r.skipped) ? ' SKIP' : ''}</td>
                  </tr>
                })}
              </tbody></table>
            </section>}
            {live.sensors.length > 0 && <section>
              <h4>Sensors</h4>
              {live.sensors.map(s => <div key={s.component} className="phys-sensor"><span>{s.component}<small>{s.kind}</small></span><code>{Object.entries(s.values).map(([k, v]) => `${k} ${typeof v === 'number' ? v.toFixed(2) : v}`).join('  ') || '—'}</code></div>)}
            </section>}
            <section>
              <div className="phys-chart-head"><h4>Telemetry</h4>
                <div className="phys-seg">{(['angle', 'current', 'rails'] as const).map(s => <button key={s} aria-pressed={series === s} onClick={() => setSeries(s)}>{s === 'angle' ? 'Joints' : s === 'current' ? 'Current' : 'Rails'}</button>)}</div>
              </div>
              <canvas ref={chart} className="phys-chart" width={320} height={150} />
            </section>
            {(sim.wiringIssues.length > 0 || sim.warnings.length > 0) && <section>
              <h4>Warnings</h4>
              <ul className="phys-list">{[...sim.wiringIssues, ...sim.warnings].map((w, i) => <li key={i}><AlertTriangle size={12} />{w}</li>)}</ul>
            </section>}
          </div>
        )}

        {tab === 'goals' && <div className="phys-scroll"><GoalList goals={live.goals} /></div>}

        {tab === 'check' && (
          <div className="phys-scroll">
            <button className="phys-primary" onClick={() => setChecked({ sim, result: sim.designCheck() })}><ShieldCheck size={14} />Run design check</button>
            <p className="phys-muted">Sweeps every actuated joint through its range and checks torque margins, power budgets and wiring before you run.</p>
            {check && <>
              <div className={`phys-verdict is-${check.verdict}`}>{check.verdict === 'pass' ? 'Design passes' : check.verdict === 'warn' ? 'Design has warnings' : 'Design fails'}</div>
              <ul className="phys-list">{check.items.map((item, i) => <li key={i} className={`is-${item.status}`}>{item.status === 'pass' ? <CheckCircle2 size={13} /> : item.status === 'warn' ? <AlertTriangle size={13} /> : <XCircle size={13} />}<div>{item.detail}{item.recommendation && <em>{item.recommendation}</em>}</div></li>)}</ul>
            </>}
          </div>
        )}

        {tab === 'events' && <div className="phys-scroll"><EventList events={live.events} /></div>}
      </aside>
    </div>
  )
}

function GoalList({ goals }: { goals: GoalResult[] }) {
  if (!goals.length) return <p className="phys-muted">No goals yet. Goals turn a run into a pass/fail test, e.g. “the pen ends inside the stand” or “the robot stays within 15° of upright”.</p>
  return <ul className="phys-list">{goals.map(g => <li key={g.id} className={g.passed ? 'is-pass' : 'is-fail'}>{g.passed ? <CheckCircle2 size={13} /> : <XCircle size={13} />}<div><b>{g.id}</b>{g.detail}</div></li>)}</ul>
}

function EventList({ events }: { events: CoSimEvent[] }) {
  if (!events.length) return <p className="phys-muted">Nothing has happened yet. Stalls, brown-outs, fuse trips, driver shutdowns, skipped steps and joint-limit hits appear here.</p>
  return <ul className="phys-list">{events.map((e, i) => <li key={i} className={e.kind.includes('recovered') || e.kind === 'disturbance' || e.kind === 'fuse_reset' ? 'is-info' : 'is-fail'}><code>{e.t.toFixed(2)}s</code><div><b>{e.kind.replace(/_/g, ' ')}{e.repeats ? ` ×${e.repeats} until ${e.until?.toFixed(2)}s` : ''}</b>{e.message}</div></li>)}</ul>
}

function EmptyWorld() {
  return (
    <div className="phys-empty">
      <Box size={30} />
      <h2>No physics world yet</h2>
      <p>The 3D bench simulates this circuit's firmware, electronics and mechanics together. Ask the agent to build the world, for example:</p>
      <blockquote>Build the physics world for this project: the arm, the desk, three pens and the pen stand, linked to the servos.</blockquote>
      <p className="phys-muted">The agent writes the world with <code>set_physics_world</code>, checks it with <code>check_physics_design</code> and proves it with <code>run_physics</code>.</p>
    </div>
  )
}

function WorldError({ message, problems }: { message: string; problems: string[] }) {
  return (
    <div className="phys-empty">
      <XCircle size={30} />
      <h2>The physics world does not load</h2>
      <p>{message}</p>
      {problems.length > 0 && <ul className="phys-list phys-errors">{problems.map((p, i) => <li key={i} className="is-fail"><XCircle size={12} />{p}</li>)}</ul>}
      <p className="phys-muted">Ask the agent to fix the world; the error above is what it will see too.</p>
    </div>
  )
}

function num(value: unknown, digits: number) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  const text = n.toFixed(digits)
  return /^-0(\.0+)?$/.test(text) ? text.slice(1) : text  // no "-0°"
}

function drawChart(canvas: HTMLCanvasElement | null, sim: CoSimulation | null, series: 'angle' | 'current' | 'rails') {
  if (!canvas || !sim) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const w = canvas.clientWidth || 320, h = canvas.clientHeight || 150
  if (canvas.width !== w * dpr) { canvas.width = w * dpr; canvas.height = h * dpr }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  const all = sim.getTelemetry()
  const end = all.length ? all[all.length - 1].t : 0
  const samples = all.filter(s => s.t >= end - 10)
  const dark = document.documentElement.dataset.theme !== 'light'
  ctx.strokeStyle = dark ? '#2c2d30' : '#e2e4e8'
  ctx.lineWidth = 1
  for (let i = 1; i < 4; i++) { ctx.beginPath(); ctx.moveTo(0, h * i / 4); ctx.lineTo(w, h * i / 4); ctx.stroke() }
  if (samples.length < 2) {
    ctx.fillStyle = dark ? '#8e8e93' : '#6e6e73'; ctx.font = '11px system-ui'; ctx.fillText('Waiting for data…', 8, 18); return
  }
  const lines: { name: string; values: number[]; dashed?: boolean }[] = []
  if (series === 'rails') {
    for (const key of Object.keys(samples[samples.length - 1].rails)) lines.push({ name: key, values: samples.map(s => s.rails[key] ?? 0) })
  } else {
    for (const key of Object.keys(samples[samples.length - 1].joints)) {
      if (series === 'current') lines.push({ name: key, values: samples.map(s => Math.abs(s.joints[key]?.current ?? 0)) })
      else {
        lines.push({ name: key, values: samples.map(s => (s.joints[key]?.q ?? 0) * 180 / Math.PI) })
        if (samples.some(s => s.joints[key]?.target !== null && s.joints[key]?.target !== undefined)) lines.push({ name: `${key} target`, values: samples.map(s => (s.joints[key]?.target ?? NaN) * 180 / Math.PI), dashed: true })
      }
    }
  }
  const finite = lines.flatMap(l => l.values.filter(Number.isFinite))
  let lo = Math.min(...finite), hi = Math.max(...finite)
  if (!(hi > lo)) { lo -= 1; hi += 1 }
  const pad = (hi - lo) * 0.08
  lo -= pad; hi += pad
  const x = (i: number) => (samples[i].t - samples[0].t) / Math.max(1e-6, samples[samples.length - 1].t - samples[0].t) * (w - 4) + 2
  const y = (v: number) => h - 14 - (v - lo) / (hi - lo) * (h - 22)
  lines.forEach((line, k) => {
    ctx.strokeStyle = SERIES_COLORS[Math.floor(k / (series === 'angle' ? 1 : 1)) % SERIES_COLORS.length]
    ctx.setLineDash(line.dashed ? [4, 3] : [])
    ctx.lineWidth = 1.5
    ctx.beginPath()
    let started = false
    line.values.forEach((v, i) => { if (!Number.isFinite(v)) { started = false; return } if (!started) { ctx.moveTo(x(i), y(v)); started = true } else ctx.lineTo(x(i), y(v)) })
    ctx.stroke()
  })
  ctx.setLineDash([])
  ctx.font = '10px system-ui'
  ctx.fillStyle = dark ? '#98989d' : '#6e6e73'
  const unit = series === 'angle' ? '°' : series === 'current' ? 'A' : 'V'
  ctx.fillText(`${hi.toFixed(series === 'angle' ? 0 : 2)}${unit}`, 4, 10)
  ctx.fillText(`${lo.toFixed(series === 'angle' ? 0 : 2)}${unit}`, 4, h - 2)
  let lx = 60
  lines.slice(0, 6).forEach((line, k) => {
    ctx.fillStyle = SERIES_COLORS[k % SERIES_COLORS.length]
    ctx.fillText(line.name, lx, h - 2)
    lx += ctx.measureText(line.name).width + 10
  })
}
