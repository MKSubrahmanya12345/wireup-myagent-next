import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ArrowRight, Check, Copy, Pencil, Search, Trash2, X } from 'lucide-react'
import { hardwareApi, type HardwareProjectSummary } from '@/lib/hardware'
import './prompt-home.css'
import './projects-page.css'

/** Square-cap chip glyph, shared with the prompt page mark. */
export function ChipMark() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="square" aria-hidden>
      <rect x="6" y="6" width="12" height="12" />
      <rect x="10" y="10" width="4" height="4" />
      <path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" />
    </svg>
  )
}

type Sort = 'recent' | 'name' | 'created'

function updatedLabel(iso?: string) {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const days = Math.floor((Date.now() - date.getTime()) / 86_400_000)
  return days <= 0 ? 'today' : days === 1 ? 'yesterday' : days < 30 ? `${days} days ago` : date.toLocaleDateString()
}

function ProjectCard({ project, onRename, onDuplicate, onDelete }: {
  project: HardwareProjectSummary
  onRename: (name: string) => Promise<void>
  onDuplicate: () => Promise<void>
  onDelete: () => Promise<void>
}) {
  const [editing, setEditing] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [name, setName] = useState(project.name)
  const [busy, setBusy] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => { if (editing) input.current?.select() }, [editing])

  async function run(action: () => Promise<void>) {
    setBusy(true)
    try { await action() } finally { setBusy(false) }
  }

  return (
    <article className="pp-box pp-project" data-busy={busy || undefined}>
      <span className="pp-corner pp-corner-tl" aria-hidden />
      <span className="pp-corner pp-corner-br" aria-hidden />
      {!editing && <Link to={`/project/${project.id}`} className="pp-box-link" aria-label={`Open ${project.name}`} />}
      <div className="pp-box-top">
        <span className="pp-box-label">PROJECT</span>
        <div className="pp-actions">
          {confirming ? <>
            <span className="pp-confirm">Delete?</span>
            <button aria-label={`Confirm delete ${project.name}`} className="pp-danger" disabled={busy} onClick={() => void run(onDelete)}><Check size={13} /></button>
            <button aria-label="Cancel delete" onClick={() => setConfirming(false)}><X size={13} /></button>
          </> : <>
            <button aria-label={`Rename ${project.name}`} title="Rename" disabled={busy} onClick={() => { setName(project.name); setEditing(true) }}><Pencil size={13} /></button>
            <button aria-label={`Duplicate ${project.name}`} title="Duplicate" disabled={busy} onClick={() => void run(onDuplicate)}><Copy size={13} /></button>
            <button aria-label={`Delete ${project.name}`} title="Delete" disabled={busy} onClick={() => setConfirming(true)}><Trash2 size={13} /></button>
          </>}
        </div>
      </div>
      {editing ? (
        <form className="pp-rename" onSubmit={event => { event.preventDefault(); if (!name.trim()) return; void run(async () => { await onRename(name.trim()); setEditing(false) }) }}>
          <input ref={input} value={name} maxLength={120} aria-label="Project name" onChange={event => setName(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') setEditing(false) }} />
          <button type="submit" aria-label="Save name" disabled={busy || !name.trim()}><Check size={14} /></button>
        </form>
      ) : <h2>{project.name}</h2>}
      <p>{project.board && project.board !== 'unselected' ? project.board : 'No board selected'}</p>
      <span className="pp-box-foot">{updatedLabel(project.updated_at) && <small>Edited {updatedLabel(project.updated_at)}</small>}OPEN <ArrowRight size={13} aria-hidden /></span>
    </article>
  )
}

export function ProjectsPage() {
  const [projects, setProjects] = useState<HardwareProjectSummary[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<Sort>('recent')
  const navigate = useNavigate()

  useEffect(() => {
    const controller = new AbortController()
    hardwareApi.listProjects({ signal: controller.signal })
      .then(({ projects }) => { setProjects(projects); setLoaded(true) })
      .catch((reason: Error) => { if (reason?.name !== 'AbortError') setError(reason.message) })
    return () => controller.abort()
  }, [])

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const filtered = needle ? projects.filter(p => `${p.name} ${p.board}`.toLowerCase().includes(needle)) : projects
    return [...filtered].sort((a, b) => sort === 'name' ? a.name.localeCompare(b.name)
      : sort === 'created' ? String(b.created_at ?? '').localeCompare(String(a.created_at ?? ''))
      : String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')))
  }, [projects, query, sort])

  async function guard(action: () => Promise<void>) {
    setError('')
    try { await action() } catch (reason) { setError((reason as Error).message) }
  }

  return (
    <div className="ph pp">
      <div className="ph-grid" aria-hidden />

      <header className="ph-top">
        <Link to="/" className="ph-mark" aria-label="WireUp home"><ChipMark /></Link>
        <nav className="ph-top-nav"><Link to="/examples" className="ph-top-link">EXAMPLES ↗</Link><Link to="/" className="ph-top-link">NEW PROJECT ↗</Link></nav>
      </header>

      <main className="pp-main">
        <section className="pp-head">
          <p className="pp-kicker">YOUR WORKSPACE</p>
          <h1>PROJECTS<span className="ph-dot" aria-hidden /></h1>
          <p className="pp-sub">Open a saved build, or describe something new to wire up.</p>
        </section>

        {projects.length > 0 && (
          <div className="pp-toolbar">
            <label className="pp-search"><Search size={14} aria-hidden /><input type="search" placeholder="Search projects or boards…" value={query} onChange={event => setQuery(event.target.value)} aria-label="Search projects" /></label>
            <select value={sort} onChange={event => setSort(event.target.value as Sort)} aria-label="Sort projects">
              <option value="recent">Last edited</option>
              <option value="created">Newest</option>
              <option value="name">Name A–Z</option>
            </select>
            <span className="pp-count">{visible.length} of {projects.length}</span>
          </div>
        )}

        {error && <p role="alert" className="pp-error">{error}</p>}

        <div className="pp-grid">
          {visible.map((project) => (
            <ProjectCard
              key={project.id}
              project={project}
              onRename={name => guard(async () => {
                const next = await hardwareApi.renameProject(project.id, name)
                setProjects(list => list.map(p => p.id === project.id ? { ...p, name: next.name, updated_at: next.updated_at } : p))
              })}
              onDuplicate={() => guard(async () => {
                const copy = await hardwareApi.duplicateProject(project.id)
                setProjects(list => [{ id: copy.id, name: copy.name, board: copy.board, revision: copy.revision, created_at: copy.created_at, updated_at: copy.updated_at } as HardwareProjectSummary, ...list])
              })}
              onDelete={() => guard(async () => {
                await hardwareApi.deleteProject(project.id)
                setProjects(list => list.filter(p => p.id !== project.id))
              })}
            />
          ))}
          {!query && <Link to="/" className="pp-box pp-box-new">
            <span className="pp-corner pp-corner-tl" aria-hidden />
            <span className="pp-corner pp-corner-br" aria-hidden />
            <span className="pp-box-label">NEW</span>
            <h2>Describe what to build</h2>
            <p>Start a fresh project from a prompt.</p>
            <span className="pp-box-foot">CREATE <ArrowRight size={13} aria-hidden /></span>
          </Link>}
          {!query && <button type="button" className="pp-box pp-box-new" onClick={() => navigate('/examples')}>
            <span className="pp-corner pp-corner-tl" aria-hidden />
            <span className="pp-corner pp-corner-br" aria-hidden />
            <span className="pp-box-label">EXAMPLES</span>
            <h2>Start from an example</h2>
            <p>300+ ready circuits with firmware.</p>
            <span className="pp-box-foot">BROWSE <ArrowRight size={13} aria-hidden /></span>
          </button>}
        </div>

        {loaded && query && !visible.length && <p className="pp-empty">No project matches “{query}”.</p>}
        {loaded && !projects.length && !error && <p className="pp-empty">No saved projects yet. Create your first one above.</p>}
      </main>
    </div>
  )
}
