import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { useNavigate } from 'react-router-dom'
import { Cpu, LoaderCircle, Search } from 'lucide-react'
import { hardwareApi, type SampleSummary } from '@/lib/hardware'
import { apiUrl } from '@/lib/api-base'
import { AppShell } from './app-shell'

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
    <AppShell wide>
      <div className="ap-page-head wu-enter">
        <div>
          <h1>Examples</h1>
          <p>{loaded ? `${examples.length} working circuits with firmware. Opening one gives you your own copy.` : 'Loading the gallery…'}</p>
        </div>
      </div>

      <div className="ap-toolbar wu-enter">
        <label className="ap-search"><Search size={15} aria-hidden />
          <input type="search" placeholder="Search: servo, OLED, ESP32, traffic light" value={query} onChange={event => setQuery(event.target.value)} aria-label="Search examples" />
        </label>
        <button type="button" className="ap-chip" aria-pressed={readyOnly} onClick={() => setReadyOnly(value => !value)}>Simulation-ready</button>
      </div>

      {categories.length > 1 && (
        <div className="ap-filters wu-enter" role="group" aria-label="Category">
          <button type="button" className="ap-chip" aria-pressed={category === 'all'} onClick={() => setCategory('all')}>All <span className="ap-mono">{examples.length}</span></button>
          {categories.map(([name, count]) => (
            <button type="button" key={name} className="ap-chip" aria-pressed={category === name} onClick={() => setCategory(name)}>
              {name.charAt(0).toUpperCase() + name.slice(1)} <span className="ap-mono">{count}</span>
            </button>
          ))}
        </div>
      )}

      {error && <p role="alert" className="ap-error">{error}</p>}
      {!loaded && !error && <div className="ap-grid">{Array.from({ length: 6 }, (_, i) => <div key={i} className="ap-skeleton is-tall" />)}</div>}

      <div className="ap-grid wu-stagger" key={`${category}|${readyOnly}`}>
        {visible.slice(0, limit).map((example, index) => (
          <button key={example.id} type="button" className="ap-example" disabled={opening !== null} data-opening={opening === example.id || undefined}
            onClick={() => void open(example)} aria-label={`Open example ${example.title}`} style={{ '--i': index } as CSSProperties}>
            <div className="ap-example-thumb">{example.thumbnail ? <img src={apiUrl(example.thumbnail)} alt="" loading="lazy" /> : <Cpu size={28} strokeWidth={1.5} />}</div>
            <div className="ap-example-body">
              <h2>{example.title}</h2>
              {example.description && <p>{example.description}</p>}
              <div className="ap-tags">
                {opening === example.id ? <span><LoaderCircle size={12} className="ap-spin" /> Opening…</span> : <>
                  {example.simulation_ready && <span className="is-ok">Sim-ready</span>}
                  {example.starter && <span>Starter</span>}
                  {example.difficulty && <span>{example.difficulty}</span>}
                  {(example.boards ?? []).slice(0, 2).map(board => <span key={board} className="ap-mono">{board}</span>)}
                </>}
              </div>
            </div>
          </button>
        ))}
      </div>
      {visible.length > limit && <button type="button" className="ap-btn ap-more" onClick={() => setLimit(value => value + PAGE)}>Show {Math.min(PAGE, visible.length - limit)} more</button>}
      {loaded && !visible.length && <p className="ap-empty">No example matches. Try another word, or describe it on the home page and the agent will build it.</p>}
    </AppShell>
  )
}
