import { useState, type FormEvent } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { agentUrl, apiUrl, isAgentAuthRequired } from '@/lib/api-base'
import './app-pages.css'

/** Email/password sign-in for the hosted agent (desktop) or backend (hosted UI). */
export function LoginPage() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [busy, setBusy] = useState(false)
  const useAgent = isAgentAuthRequired()

  function safeNext(): string {
    const value = new URLSearchParams(window.location.search).get('next') || '/'
    return value.startsWith('/') && !value.startsWith('//') ? value : '/'
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      const loginUrl = useAgent ? agentUrl('/api/login') : apiUrl('/api/auth/login')
      const payload = useAgent
        ? { email: email.trim(), password, next: safeNext() }
        : { email: email.trim(), password }
      const response = await fetch(loginUrl, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.detail || `HTTP ${response.status}`)
      if (useAgent) {
        const session = await fetch(agentUrl('/api/me'), { credentials: 'include' })
        if (!session.ok) throw new Error('Sign-in was not accepted. Try again.')
      }
      window.location.assign(safeNext())
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Sign in failed')
      setBusy(false)
    }
  }

  async function requestAccess() {
    setError('')
    try {
      const response = await fetch(apiUrl('/api/auth/request-access'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim() }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.detail || `HTTP ${response.status}`)
      setError(data.message || 'Your request is with the administrator.')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Request failed')
    }
  }

  return (
    <div className="ap ap-auth">
      <div className="ap-auth-backdrop" aria-hidden="true"><i /><i /><i /></div>
      <form onSubmit={onSubmit} className="ap-auth-card wu-stagger" data-busy={busy || undefined}>
        <div className="ap-auth-head">
          <img src="/wireup-logo.png" alt="" width={28} height={28} className="ap-auth-logo" />
          <div>
            <h1>Sign in to WireUp</h1>
            <p>Welcome back.</p>
          </div>
        </div>
        <label className="ap-field">
          <span>Email</span>
          <input id="login-email" type="email" placeholder="you@example.com" autoComplete="username" required autoFocus value={email} onChange={event => setEmail(event.target.value)} />
        </label>
        <label className="ap-field">
          <span>Password</span>
          <div className="ap-field-wrap">
            <input id="login-password" type={showPassword ? 'text' : 'password'} placeholder="••••••••" autoComplete="current-password" required value={password} onChange={event => setPassword(event.target.value)} />
            <button type="button" className="ap-field-eye" aria-label={showPassword ? 'Hide password' : 'Show password'} aria-pressed={showPassword} onClick={() => setShowPassword(value => !value)}>{showPassword ? <EyeOff size={15} /> : <Eye size={15} />}</button>
          </div>
        </label>
        <button className="ap-btn ap-btn-primary ap-btn-block" type="submit" disabled={busy}>{busy ? <><span className="ap-auth-spin" />Signing in…</> : 'Sign in'}</button>
        {error && <p className="ap-auth-error" role="alert">{error}</p>}
        {!useAgent && <p className="ap-auth-foot">New to WireUp? <button className="ap-auth-link" type="button" onClick={() => void requestAccess()}>Request access</button></p>}
      </form>
    </div>
  )
}
