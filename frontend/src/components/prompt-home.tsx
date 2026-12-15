import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ArrowUp, ImagePlus, LoaderCircle, X } from 'lucide-react'
import { hardwareApi, type HardwareProjectSummary } from '@/lib/hardware'
import { projectTitle } from '@/lib/project-title'
import { AppShell } from './app-shell'
import { updatedLabel } from '@/lib/relative-time'
import { Segmented } from './ui/segmented'

const IDEAS = [
  'A robotic arm that drops my pens into the pen stand',
  'Temperature on an OLED, warning above 30 °C',
  'Self-balancing robot with an MPU6050',
  'Traffic light with a pedestrian button',
]

/** Hints shown in the empty composer, one at a time. */
const HINTS = [
  'Describe a device…',
  'A plant monitor that beeps when the soil is dry',
  'An ESP32 that posts the room temperature every minute',
  'A two-joint arm that sorts red and blue blocks',
]

type Mode = 'lite' | 'pro'

export function PromptHome() {
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [mode, setMode] = useState<Mode>('lite')
  const [image, setImage] = useState<File | null>(null)
  const [hint, setHint] = useState(0)
  const [focused, setFocused] = useState(false)
  const [recent, setRecent] = useState<HardwareProjectSummary[]>([])
  const textarea = useRef<HTMLTextAreaElement | null>(null)
  const fileInput = useRef<HTMLInputElement | null>(null)
  const navigate = useNavigate()

  useEffect(() => {
    const controller = new AbortController()
    hardwareApi.listProjects({ signal: controller.signal })
      .then(({ projects }) => setRecent([...projects].sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? ''))).slice(0, 3)))
      .catch(() => { /* the list is a convenience */ })
    return () => controller.abort()
  }, [])

  // Rotate the hint while the composer is empty and idle; stop once the user engages.
  useEffect(() => {
    if (prompt || focused) return
    const timer = window.setInterval(() => setHint(i => (i + 1) % HINTS.length), 3600)
    return () => window.clearInterval(timer)
  }, [prompt, focused])

  // Grow the composer with its content, up to a cap.
  useEffect(() => {
    const el = textarea.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`
  }, [prompt])

  const create = async (description = prompt.trim()) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const project = await hardwareApi.createProject(projectTitle(description))
      navigate(`/project/${project.id}`, { state: { initialPrompt: description, mode } })
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Could not create your workspace.')
      setBusy(false)
    }
  }

  const build = () => {
    if (!prompt.trim()) { textarea.current?.focus(); return }
    void create()
  }

  const empty = !prompt.trim()

  return (
    <AppShell>
      <section className="ap-home wu-stagger">
        <h1 style={{ '--i': 0 } as CSSProperties}>What should we build?</h1>
        <p className="ap-lede" style={{ '--i': 1 } as CSSProperties}>
          Describe a device. WireUp wires the circuit, writes and compiles the firmware, and simulates it, in 3D physics when it moves.
        </p>

        <form className="ap-composer" data-busy={busy || undefined} style={{ '--i': 2 } as CSSProperties}
          onSubmit={event => { event.preventDefault(); build() }}>
          <div className="ap-composer-field">
            <textarea
              id="prototype-idea"
              ref={textarea}
              rows={3}
              aria-label="Describe what you want to build"
              value={prompt}
              maxLength={16000}
              disabled={busy}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              onChange={event => setPrompt(event.target.value)}
              onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); build() } }}
            />
            {!prompt && <span key={focused ? 'f' : hint} className="ap-hint" aria-hidden>{focused ? HINTS[0] : HINTS[hint]}</span>}
          </div>
          {image && (
            <div className="ap-attachment">
              <ImagePlus size={14} aria-hidden />
              <span>{image.name}</span>
              <button type="button" aria-label="Remove image" onClick={() => setImage(null)}><X size={13} /></button>
            </div>
          )}
          <div className="ap-composer-bar">
            <button type="button" className="ap-icon" aria-label="Attach an image" title="Attach an image" onClick={() => fileInput.current?.click()}>
              <ImagePlus size={16} />
            </button>
            <input ref={fileInput} type="file" accept="image/*" hidden
              onChange={event => { setImage(event.target.files?.[0] ?? null); event.target.value = '' }} />
            <span className="ap-spacer" />
            <Segmented<Mode> label="Agent mode" size="sm" value={mode} onChange={setMode} options={[
              { value: 'lite', label: 'Lite', title: 'Faster, for small builds' },
              { value: 'pro', label: 'Pro', title: 'Plans first, for bigger builds' },
            ]} />
            <button type="submit" className="ap-send" disabled={busy || empty} aria-label="Build">
              {busy ? <LoaderCircle size={16} className="ap-spin" /> : <ArrowUp size={16} strokeWidth={2.25} />}
            </button>
          </div>
        </form>

        {error && <p role="alert" className="ap-error">{error}</p>}

        <div className="ap-ideas" style={{ '--i': 3 } as CSSProperties}>
          {IDEAS.map(value => (
            <button key={value} type="button" onClick={() => { setPrompt(value); textarea.current?.focus() }}>{value}</button>
          ))}
        </div>

        {recent.length > 0 && (
          <div className="ap-recent" style={{ '--i': 4 } as CSSProperties}>
            <div className="ap-recent-head"><span>Continue</span><Link to="/projects">All projects</Link></div>
            {recent.map(project => (
              <Link key={project.id} to={`/project/${project.id}`} className="ap-recent-row">
                <span className="ap-recent-name">{project.name}</span>
                <span className="ap-mono">{project.board && project.board !== 'unselected' ? project.board : '—'}</span>
                <span className="ap-recent-time">{updatedLabel(project.updated_at)}</span>
              </Link>
            ))}
          </div>
        )}
      </section>
    </AppShell>
  )
}
