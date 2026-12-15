import type { ReactNode } from 'react'
import { Link, NavLink } from 'react-router-dom'
import { Moon, Sun } from 'lucide-react'
import { useTheme } from '@/lib/theme'
import './app-pages.css'

const NAV = [
  { to: '/', label: 'New', end: true },
  { to: '/projects', label: 'Projects', end: false },
  { to: '/examples', label: 'Examples', end: false },
]

/** Top bar and page frame shared by Home, Projects and Examples. */
export function AppShell({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  const { theme, toggleTheme } = useTheme()
  return (
    <div className="ap">
      <header className="ap-top">
        <Link to="/" className="ap-brand" aria-label="WireUp home">
          <img src="/wireup-logo.png" alt="" width={22} height={22} />
          <span>WireUp</span>
        </Link>
        <nav className="ap-nav" aria-label="Main">
          {NAV.map(item => (
            <NavLink key={item.to} to={item.to} end={item.end} className={({ isActive }) => `ap-nav-link${isActive ? ' is-active' : ''}`}>
              {item.label}
            </NavLink>
          ))}
        </nav>
        <button type="button" className="ap-icon" onClick={toggleTheme} aria-label={theme === 'dark' ? 'Switch to light appearance' : 'Switch to dark appearance'}>
          {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
        </button>
      </header>
      <main className={`ap-main${wide ? ' is-wide' : ''}`}>{children}</main>
    </div>
  )
}
