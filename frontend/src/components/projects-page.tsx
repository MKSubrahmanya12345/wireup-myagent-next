import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { Link } from 'react-router-dom'
import { Copy, MoreHorizontal, Pencil, Plus, Search, Trash2 } from 'lucide-react'
import { hardwareApi, type HardwareProjectSummary } from '@/lib/hardware'
import { AppShell } from './app-shell'
import { updatedLabel } from '@/lib/relative-time'
import { Segmented } from './ui/segmented'

type Sort = 'recent' | 'name' | 'created'

function ProjectRow({ project, index, onRename, onDuplicate, onDelete }: {
  project: HardwareProjectSummary
  index: number
  onRename: (name: string) => Promise<void>
  onDuplicate: () => Promise<void>
  onDelete: () => Promise<void>
}) {
  const [editing, setEditing] = useState(false)
  const [menu, setMenu] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [name, setName] = useState(project.name)
  const [busy, setBusy] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  useEffect(() => { if (editing) input.current?.select() }, [editing])
  useEffect(() => {
    if (!menu) return
    const close = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) { setMenu(false); setConfirming(false) } }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { setMenu(false); setConfirming(false) } }
    window.addEventListener('pointerdown', close)
    window.addEventListener('keydown', escape)
    return () => { window.removeEventListener('pointerdown', close); window.removeEventListener('keydown', escape) }
  }, [menu])

  async function run(action: () => Promise<void>) {
    setBusy(true)
    try { await action() } finally { setBusy(false) }
  }

  const board = project.board && project.board !== 'unselected' ? project.board : 'No board'
  return (
    <article className="ap-project" data-busy={busy || undefined} data-open={menu || undefined} style={{ '--i': index } as CSSProperties}>
      {!editing && <Link to={`/project/${project.id}`} className="ap-cover-link" aria-label={`Open ${project.name}`} />}
      {editing ? (
        <form className="ap-rename" onSubmit={event => { event.preventDefault(); if (!name.trim()) return; void run(async () => { await onRename(name.trim()); setEditing(false) }) }}>
          <input ref={input} value={name} maxLength={120} aria-label="Project name" onChange={event => setName(event.target.value)}
            onBlur={() => setEditing(false)} onKeyDown={event => { if (event.key === 'Escape') setEditing(false) }} />
        </form>
      ) : <h2>{project.name}</h2>}
      <div className="ap-project-meta">
        <span className="ap-mono">{board}</span>
        <span>{updatedLabel(project.updated_at)}</span>
      </div>
      <div className="ap-project-menu" ref={menuRef}>
        <button type="button" className="ap-icon ap-icon-sm" aria-label={`Actions for ${project.name}`} aria-expanded={menu} onClick={() => setMenu(open => !open)}>
          <MoreHorizontal size={16} />
        </button>
        {menu && (
          <div className="ap-menu" role="menu">
            {confirming ? <>
              <p>Delete “{project.name}”? This cannot be undone.</p>
              <div className="ap-menu-confirm">
                <button type="button" className="ap-btn ap-btn-sm" onClick={() => setConfirming(false)}>Cancel</button>
                <button type="button" className="ap-btn ap-btn-sm ap-btn-danger" disabled={busy} onClick={() => void run(onDelete)}>Delete</button>
              </div>
            </> : <>
              <button type="button" role="menuitem" onClick={() => { setMenu(false); setName(project.name); setEditing(true) }}><Pencil size={14} />Rename</button>
              <button type="button" role="menuitem" disabled={busy} onClick={() => { setMenu(false); void run(onDuplicate) }}><Copy size={14} />Duplicate</button>
              <button type="button" role="menuitem" className="is-danger" onClick={() => setConfirming(true)}><Trash2 size={14} />Delete…</button>
            </>}
          </div>
        )}
      </div>
    </article>
  )
}

export function ProjectsPage() {
  const [projects, setProjects] = useState<HardwareProjectSummary[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<Sort>('recent')

  useEffect(() => {
    const controller = new AbortController()
    hardwareApi.listProjects({ signal: controller.signal })
      .then(({ projects }) => { setProjects(projects); setLoaded(true) })
      .catch((reason: Error) => { if (reason?.name !== 'AbortError') { setError(reason.message); setLoaded(true) } })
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
    <AppShell wide>
      <div className="ap-page-head wu-enter">
        <div>
          <h1>Projects</h1>
          <p>{loaded ? `${projects.length} project${projects.length === 1 ? '' : 's'}` : 'Loading…'}</p>
        </div>
        <Link to="/" className="ap-btn ap-btn-primary"><Plus size={15} />New project</Link>
      </div>

      {projects.length > 0 && (
        <div className="ap-toolbar wu-enter">
          <label className="ap-search"><Search size={15} aria-hidden />
            <input type="search" placeholder="Search by name or board" value={query} onChange={event => setQuery(event.target.value)} aria-label="Search projects" />
          </label>
          <Segmented<Sort> label="Sort" value={sort} onChange={setSort} options={[
            { value: 'recent', label: 'Recent' },
            { value: 'created', label: 'Newest' },
            { value: 'name', label: 'A–Z' },
          ]} />
        </div>
      )}

      {error && <p role="alert" className="ap-error">{error}</p>}

      {!loaded && <div className="ap-grid">{Array.from({ length: 6 }, (_, i) => <div key={i} className="ap-skeleton" />)}</div>}

      <div className="ap-grid wu-stagger" key={`${sort}|${query ? 'q' : ''}`}>
        {visible.map((project, index) => (
          <ProjectRow
            key={project.id}
            project={project}
            index={index}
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
      </div>

      {loaded && query && !visible.length && <p className="ap-empty">No project matches “{query}”.</p>}
      {loaded && !projects.length && !error && (
        <div className="ap-empty-state wu-enter">
          <p>No projects yet. Describe a device and WireUp builds the first one.</p>
          <div><Link to="/" className="ap-btn ap-btn-primary">Describe a device</Link><Link to="/examples" className="ap-btn">Browse examples</Link></div>
        </div>
      )}
    </AppShell>
  )
}
