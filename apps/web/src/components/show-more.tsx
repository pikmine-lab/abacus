'use client'

import { useRouter } from 'next/navigation'
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'

/** Part of a list, and where the rest starts. */
export interface Page<Row> {
  rows: Row[]
  /** What reads the following page. Empty: nothing is read yet, not even the start. Null: this is the end. */
  next: string | null
}

/** Reads what follows a place in the list, `limit` rows at most when its source can tell. */
export type ReadPage<Row> = (after: string, limit: number, signal: AbortSignal) => Promise<Page<Row>>

/** The session ended since the page was opened. */
class SignedOut extends Error {}

/** The page a route of the app answered with. */
export async function pageIn<Row>(response: Response): Promise<Page<Row>> {
  if (response.status === 401) throw new SignedOut()
  if (!response.ok) throw new Error(`${new URL(response.url).pathname}: ${response.status}`)
  return await response.json()
}

/** How many rows are asked for at a time, and the most one request brings when many are read again. */
const PAGE_SIZE = 100
const MAX_PAGE = 500

/** Each row once, where it first comes: one that moved between two pages is in both. */
function once<Row extends { id: string }>(rows: Row[]): Row[] {
  const seen = new Set<string>()
  return rows.filter(({ id }) => !seen.has(id) && seen.add(id))
}

/**
 * A list the page gives the start of, and whose rest is read when it is asked
 * for. A gesture on any row gives the page a new `first`: as many rows as were
 * shown are then read again after it, so that a corrected row never keeps its
 * former figures. Once the session ended, asking leads to the sign-in page.
 *
 * `selection` names what is listed, where the same component can go from one
 * selection to another: what was read, and what is being read, goes with the
 * former one. A `key` would do it too, but would build again what is around the
 * rows, and the header whose press chose the order would lose the focus.
 */
export function usePages<Row extends { id: string }>(first: Page<Row>, read: ReadPage<Row>, selection = '') {
  const router = useRouter()
  const [listed, setListed] = useState(selection)
  const [asked, setAsked] = useState({ rows: first.rows.length })
  const [list, setList] = useState({ of: first, ...first })
  const [status, setStatus] = useState<'idle' | 'reading' | 'failed'>('idle')
  if (listed !== selection) {
    setListed(selection)
    setAsked({ rows: first.rows.length })
    setList({ of: first, ...first })
    setStatus('idle')
  }
  const known = list.of === first ? list : { of: first, ...first }

  // biome-ignore lint/correctness/useExhaustiveDependencies: a reading starts when more is asked for or the page changes, from what is known then
  useEffect(() => {
    const missing = asked.rows - known.rows.length
    if (missing <= 0 || known.next === null) return setStatus('idle')
    const controller = new AbortController()
    setStatus('reading')
    const readOn = async () => {
      const more: Row[] = []
      let next: string | null = known.next
      while (next !== null && more.length < missing) {
        const page = await read(next, Math.min(missing - more.length, MAX_PAGE), controller.signal)
        more.push(...page.rows)
        next = page.next
      }
      return { of: first, rows: once([...known.rows, ...more]), next }
    }
    readOn()
      .then((whole) => {
        if (controller.signal.aborted) return
        setList(whole)
        setStatus('idle')
      })
      .catch((error) => {
        // Aborted, the newer reading owns the state.
        if (controller.signal.aborted) return
        if (error instanceof SignedOut) return router.push('/login')
        // What was read after a former `first` is not shown as if it were up to date.
        setList(known)
        setStatus('failed')
      })
    return () => controller.abort()
  }, [first, asked])

  // Until they are read again, the rows after a former `first` keep their place.
  // One that was read and no longer is (a statement just validated) keeps them all.
  const former = first.rows.length > 0 ? list.rows.slice(list.of.rows.length) : list.rows
  return {
    rows: list.of === first || first.next === null ? known.rows : once([...first.rows, ...former]),
    more: known.next !== null,
    status,
    /** One page further than what is read; after a failure, what was asked for then. */
    readMore: () => setAsked({ rows: Math.max(asked.rows, known.rows.length + PAGE_SIZE) }),
    readAll: () => setAsked({ rows: Number.POSITIVE_INFINITY }),
  }
}

/**
 * "Show more", at the end of a list that `usePages` reads. The rows come under
 * those already there and the reader stays where they were. It says it is
 * loading, stops answering clicks until the rows are there, and when they do
 * not come says so and can be pressed again.
 */
export function ShowMore({
  pages: { status, readMore },
  label,
  pendingLabel,
  failedLabel,
}: {
  pages: Pick<ReturnType<typeof usePages>, 'status' | 'readMore'>
  label: string
  pendingLabel: string
  failedLabel: string
}) {
  const reading = status === 'reading'
  return (
    <>
      {status === 'failed' && (
        <p role="alert" className="text-[12.5px] text-destructive">
          {failedLabel}
        </p>
      )}
      <Button
        variant="link"
        className="h-auto self-start p-0 text-[12.5px] font-normal text-muted-foreground underline-offset-2 hover:text-primary"
        // Not disabled while it reads: it would lose the focus of whoever pressed it.
        aria-disabled={reading}
        onClick={() => reading || readMore()}
      >
        {reading ? pendingLabel : label}
      </Button>
    </>
  )
}
