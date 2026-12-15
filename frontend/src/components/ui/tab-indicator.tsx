import { useLayoutEffect, useRef, useState } from 'react'

/**
 * Drop inside any role="tablist" (or a group whose buttons use aria-selected /
 * aria-pressed / .active): a pill follows the selected button with the shared
 * spring. Watches the parent, so the tab logic itself stays untouched.
 */
export function TabIndicator({ className = '' }: { className?: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [box, setBox] = useState<{ x: number; y: number; w: number; h: number } | null>(null)
  const [ready, setReady] = useState(false)

  useLayoutEffect(() => {
    const parent = ref.current?.parentElement
    if (!parent) return
    const measure = () => {
      const active = parent.querySelector<HTMLElement>(':scope > [aria-selected="true"], :scope > [aria-pressed="true"], :scope > .active')
      if (!active) { setBox(null); return }
      setBox({ x: active.offsetLeft, y: active.offsetTop, w: active.offsetWidth, h: active.offsetHeight })
    }
    measure()
    // First placement without a slide; later changes animate.
    const frame = requestAnimationFrame(() => setReady(true))
    const mutations = new MutationObserver(measure)
    mutations.observe(parent, { subtree: true, attributes: true, attributeFilter: ['aria-selected', 'aria-pressed', 'class'], childList: true })
    const sizes = new ResizeObserver(measure)
    sizes.observe(parent)
    return () => { cancelAnimationFrame(frame); mutations.disconnect(); sizes.disconnect() }
  }, [])

  return (
    <span ref={ref} aria-hidden className={`wu-tab-indicator${ready ? ' is-ready' : ''} ${className}`}
      style={box ? { transform: `translate(${box.x}px, ${box.y}px)`, width: box.w, height: box.h, opacity: 1 } : { opacity: 0 }} />
  )
}
