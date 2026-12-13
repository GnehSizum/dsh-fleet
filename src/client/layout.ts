import { useLayoutEffect, useState } from 'react'

type Surface = 'panel' | 'cluster'

export function isNarrow(surface: Surface, width: number, rem: number) {
  return width < (surface === 'panel' ? 47 * rem : 720)
}

export function useNarrow(surface: Surface, element: HTMLElement | null) {
  const [narrow, setNarrow] = useState(false)
  useLayoutEffect(() => {
    if (!element) return
    const viewport = window.visualViewport
    const measure = () => {
      if (!element.clientWidth) return
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize)
      setNarrow(isNarrow(surface, element.clientWidth, rem))
    }
    const resize = () => {
      measure()
      if (!viewport || element.matches('header')) return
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
      if (!element.matches('header')) element.style.removeProperty('--fleet-visible-height')
    }
  }, [element, surface])
  return narrow
}
