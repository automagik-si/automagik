// At this width the sidebar leaves more room for row names and the header groups its actions.
import { useEffect, useState } from 'react'

export const NARROW = 620

/** Whether the window is at the phone's width, kept live across resizes. */
export function useNarrow() {
  const [narrow, setNarrow] = useState(typeof window !== 'undefined' && window.innerWidth <= NARROW)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
    const read = () => setNarrow(window.innerWidth <= NARROW)
    read()
    window.addEventListener('resize', read)
    return () => window.removeEventListener('resize', read)
  }, [])
  return narrow
}
