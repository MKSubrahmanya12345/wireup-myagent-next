import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Cpu, LoaderCircle, Search } from 'lucide-react'
import { hardwareApi, type SampleSummary } from '@/lib/hardware'
import { apiUrl } from '@/lib/api-base'
import { ChipMark } from './projects-page'
import './prompt-home.css'
import './projects-page.css'

const PAGE = 48

export function ExamplesPage() {
  const [examples, setExamples] = useState<SampleSummary[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('all')
  const [readyOnly, setReadyOnly] = useState(false)
  const [limit, setLimit] = useState(PAGE)
  const [opening, setOpening] = useState<string | null>(null)
  const navigate = useNavigate()

  useEffect(() => {
    const controller = new AbortController()
    hardwareApi.listSamples({ signal: controller.signal })
      .then(({ examples }) => { setExamples(examples); setLoaded(true) })
      .catch((reason: Error) => { if (reason?.name !== 'AbortError') setError(reason.message) })
    return () => controller.abort()
  }, [])

  const categories = useMemo(() => {
    const counts = new Map<string, number>()
    for (const example of examples) counts.set(example.category || 'other', (counts.get(example.category || 'other') ?? 0) + 1)
    return [...counts.entries()].sort((a, b) => b[1] - a[1])
  }, [examples])

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return examples
      .filter(example => category === 'all' || (example.category || 'other') === category)
      .filter(example => !readyOnly || example.simulation_ready)
      .filter(example => !needle || `${example.title} ${example.description ?? ''} ${example.category ?? ''} ${(example.boards ?? []).join(' ')}`.toLowerCase().includes(needle))
      .sort((a, b) => Number(b.starter ?? false) - Number(a.starter ?? false) || Number(b.simulation_ready ?? false) - Number(a.simulation_ready ?? false))
  }, [examples, query, category, readyOnly])

  useEffect(() => { setLimit(PAGE) }, [query, category, readyOnly])

  async function open(example: SampleSummary) {
    setError('')
    setOpening(example.id)
    try {
      const project = await hardwareApi.openSample(example.id)
      navigate(`/project/${project.id}`)
    } catch (reason) {
      setError((reason as Error).message)
      setOpening(null)
    }
  }

  return (
    <div className="ph pp">
      <div className="ph-grid" aria-hidden />
      <header className="ph-top">
        <Link to="/" className="ph-mark" aria-label="WireUp home"><ChipMark /></Link>
        <nav className="ph-top-nav"><Link to="/projects" className="ph-top-link">PROJECTS ↗</Link><Link to="/" className="ph-top-link">NEW PROJECT ↗</Link></nav>
      </header>

      <main className="pp-main">
        <section className="pp-head">
          <p className="pp-kicker">START FROM A WORKING CIRCUIT</p>
          <h1>EXAMPLES<span className="ph-dot" aria-hidden /></h1>
          <p className="pp-sub">{loaded ? `${examples.length} circuits with firmware.` : 'Loading the gallery…'} Open one to get your own copy, then ask the agent to change it.</p>
        </section>

        <div className="pp-toolbar">
          <label className="pp-search"><Search size={14} aria-hidden /><input type="search" placeholder="Search: servo, OLED, ESP32, traffic light…" value={query} onChange={event => setQuery(event.target.value)} aria-label="Search examples" /></label>
          <button type="button" className="ex-chip" aria-pressed={readyOnly} onClick={() => setReadyOnly(value => !value)}>SIMULATION-READY</button>
          <span className="pp-count">{visible.length} shown</span>
        </div>
        {categories.length > 1 && <div className="ex-filters" role="group" aria-label="Category">
          <button type="button" className="ex-chip" aria-pressed={category === 'all'} onClick={() => setCategory('all')}>ALL<small>{examples.length}</small></button>
          {categories.map(([name, count]) => <button type="button" key={name} className="ex-chip" aria-pressed={category === name} onClick={() => setCategory(name)}>{name.toUpperCase()}<small>{count}</small></button>)}
        </div>}

        {error && <p role="alert" className="pp-error">{error}</p>}
        {!loaded && !error && <p className="pp-empty"><LoaderCircle size={14} className="hw-spin" /> Loading examples…</p>}

        <div className="pp-grid">
          {visible.slice(0, limit).map(example => (
            <button key={example.id} type="button" className="pp-box ex-card" disabled={opening !== null} onClick={() => void open(example)} aria-label={`Open example ${example.title}`}>
              <span className="pp-corner pp-corner-tl" aria-hidden />
              <span className="pp-corner pp-corner-br" aria-hidden />
              <div className="ex-thumb">{example.thumbnail ? <img src={apiUrl(example.thumbnail)} alt="" loading="lazy" /> : <Cpu size={34} />}</div>
              <div className="ex-body">
                <span className="pp-box-label">{opening === example.id ? 'OPENING…' : (example.category || 'example').toUpperCase()}</span>
                <h2>{example.title}</h2>
                {example.description && <p>{example.description}</p>}
                <div className="ex-meta">
                  {example.starter && <span>Starter</span>}
                  {example.simulation_ready && <span className="ex-ready">Sim-ready</span>}
                  {example.difficulty && <span>{example.difficulty}</span>}
                  {(example.boards ?? []).slice(0, 2).map(board => <span key={board}>{board}</span>)}
                </div>
              </div>
            </button>
          ))}
        </div>
        {visible.length > limit && <button type="button" className="ex-more" onClick={() => setLimit(value => value + PAGE)}>SHOW MORE ({visible.length - limit} left)</button>}
        {loaded && !visible.length && <p className="pp-empty">No example matches. Try another word, or describe it on the home page and the agent will build it.</p>}
      </main>
    </div>
  )
}
