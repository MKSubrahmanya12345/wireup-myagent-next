import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

type TypewriterOptions = {
  /** Pause the animation (for example while the user has unsaved edits). */
  enabled?: boolean
  /** Changing this resets instantly, e.g. when the open file changes. */
  resetKey?: string
  /** How long a full reveal should take. Long files get a floor by length. */
  durationMs?: number
  /** A change smaller than this appears immediately instead of typing. */
  minChars?: number
  /** Skip the animation for the very first text this hook sees. */
  animateOnMount?: boolean
}

type TypewriterState = {
  /** Text to render right now (equal to `text` when idle). */
  display: string
  /** True while characters are still being revealed. */
  typing: boolean
  /** Reveal everything immediately and stop. */
  skip: () => void
}

function longestCommonPrefix(left: string, right: string): number {
  const max = Math.min(left.length, right.length)
  let index = 0
  while (index < max && left[index] === right[index]) index += 1
  return index
}

/**
 * Reveal changing text one slice at a time so an agent-authored file looks like
 * it is being typed. The hook is presentation-only: callers keep the canonical
 * text in their own state and render `display` while `typing` is true.
 */
export function useTypewriter(text: string, options: TypewriterOptions = {}): TypewriterState {
  const {
    enabled = true,
    resetKey = '',
    durationMs = 1600,
    minChars = 16,
    animateOnMount = false,
  } = options

  const [display, setDisplay] = useState(text)
  const [typing, setTyping] = useState(false)
  const frame = useRef<number | null>(null)
  const shown = useRef(text)
  const key = useRef(resetKey)
  const mounted = useRef(false)

  const stop = useCallback((next?: string) => {
    if (frame.current !== null) {
      cancelAnimationFrame(frame.current)
      frame.current = null
    }
    if (next !== undefined) {
      shown.current = next
      setDisplay(next)
    }
    setTyping(false)
  }, [])

  const skip = useCallback(() => stop(text), [stop, text])

  useLayoutEffect(() => {
    // Switching files should never replay the previous file as a typing run.
    if (key.current !== resetKey) {
      key.current = resetKey
      stop(text)
      return
    }
    if (!mounted.current) {
      mounted.current = true
      shown.current = text
      setDisplay(text)
      if (!animateOnMount) return
    }

    if (!enabled || text === shown.current) {
      stop(text)
      return
    }
    // Respect the OS reduced-motion preference the same way the CSS pauses do.
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      stop(text)
      return
    }
    // The first load of an empty editor is not an agent typing run.
    if (!shown.current && text) {
      stop(text)
      return
    }

    const prefix = longestCommonPrefix(shown.current, text)
    const remaining = text.length - prefix
    if (remaining < minChars) {
      stop(text)
      return
    }

    const start = text.slice(0, prefix)
    shown.current = start
    setDisplay(start)
    setTyping(true)

    const startedAt = performance.now()
    const duration = Math.min(3200, Math.max(durationMs, remaining * 4))
    const tick = (now: number) => {
      const ratio = Math.min(1, (now - startedAt) / duration)
      const count = prefix + Math.floor(remaining * ratio)
      shown.current = text.slice(0, count)
      setDisplay(shown.current)
      if (ratio < 1) {
        frame.current = requestAnimationFrame(tick)
      } else {
        frame.current = null
        shown.current = text
        setDisplay(text)
        setTyping(false)
      }
    }
    frame.current = requestAnimationFrame(tick)

    return () => {
      if (frame.current !== null) {
        cancelAnimationFrame(frame.current)
        frame.current = null
      }
    }
  }, [animateOnMount, durationMs, enabled, minChars, resetKey, stop, text])

  useEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current)
  }, [])

  return { display, typing, skip }
}
