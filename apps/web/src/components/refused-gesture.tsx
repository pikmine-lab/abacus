'use client'

import { useSearchParams } from 'next/navigation'
import { useEffect } from 'react'

const PARAM = 'error'

/**
 * Why the last gesture of a plain form was refused. Its action comes back to
 * the page with the reason in the address (`errorRedirect`), which forgets it
 * as soon as it is shown: the words stay until the page is next refreshed, as
 * any gesture that goes through does, and nothing is left to say them again.
 */
export function RefusedGesture({ message }: { message: string | undefined }) {
  const inAddress = useSearchParams().has(PARAM)
  useEffect(() => {
    if (!inAddress) return
    // On a loaded page the router starts following the history after this
    // effect: rewritten right now, the address would come back at its next move.
    const rewriting = setTimeout(() => {
      const url = new URL(window.location.href)
      url.searchParams.delete(PARAM)
      // Null state: Next takes the call as a plain rewrite and keeps its router in step.
      window.history.replaceState(null, '', url)
    })
    return () => clearTimeout(rewriting)
  }, [inAddress])

  if (!message) return null
  return (
    <p
      role="alert"
      className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-[12.5px] text-destructive"
    >
      {message}
    </p>
  )
}
