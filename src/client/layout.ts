import { useLayoutEffect, useState } from 'react'

export function isNarrow(width: number, rem: number) {
  return width < 47 * rem
}

export function useNarrow(element: HTMLElement | null) {
  const [narrow, setNarrow] = useState(false)
  useLayoutEffect(() => {
    if (!element) return
    const viewport = window.visualViewport
    const measure = () => {
      if (!element.clientWidth) return
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize)
      setNarrow(isNarrow(element.clientWidth, rem))
    }
    const resize = () => {
      measure()
      if (!viewport) return
      element.style.setProperty('--fleet-visible-height', `${viewport.height}px`)
      const field = element.querySelector<HTMLElement>('input:focus, textarea:focus')
      if (field && field.getBoundingClientRect().bottom > viewport.offsetTop + viewport.height) {
        field.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
    }
    resize()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    viewport?.addEventListener('resize', resize)
    return () => {
      observer.disconnect()
      viewport?.removeEventListener('resize', resize)
      element.style.removeProperty('--fleet-visible-height')
    }
  }, [element])
  return narrow
}
