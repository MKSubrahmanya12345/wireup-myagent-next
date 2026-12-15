import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'

/**
 * Segmented control with a pill that slides to the selected option
 * (--ease-spring, --d-slide). The pill is measured, not guessed, so labels of
 * any width work. Rules: .claude/skills/wireup-ui/SKILL.md §5–6.
 */
export function Segmented<T extends string>({ value, options, onChange, label, size = 'md', className = '' }: {
  value: T
  options: { value: T; label: ReactNode; title?: string }[]
  onChange: (value: T) => void
  label: string
  size?: 'sm' | 'md'
  className?: string
}) {
  const root = useRef<HTMLDivElement>(null)
  const [pill, setPill] = useState<{ x: number; w: number } | null>(null)

  useLayoutEffect(() => {
    const el = root.current?.querySelector<HTMLButtonElement>(`[data-value="${CSS.escape(value)}"]`)
    if (!el) return
    const measure = () => setPill({ x: el.offsetLeft, w: el.offsetWidth })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [value, options.length])

  return (
    <div ref={root} role="tablist" aria-label={label} className={`wu-seg wu-seg-${size} ${className}`}>
      {pill && <span aria-hidden className="wu-seg-pill" style={{ transform: `translateX(${pill.x}px)`, width: pill.w }} />}
      {options.map(option => (
        <button key={option.value} type="button" role="tab" data-value={option.value} title={option.title}
          aria-selected={option.value === value} onClick={() => onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  )
}
