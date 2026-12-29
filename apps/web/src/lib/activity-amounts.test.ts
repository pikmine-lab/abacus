import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

// `format.eur` rounds to the euro unless told otherwise, and the Activity
// screen reads every amount to the cent: its totals are checked against the
// lines under them and against the bank. No component is rendered in tests,
// so the calls are read from the sources: the page, what it imports from
// `components`, and the words that write a threshold.
const src = new URL('../', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, src), 'utf8')

const PAGE = 'app/(app)/activity/page.tsx'
// The delta line of `stats` belongs to other screens: no tile of this one has a delta.
const components = [...read(PAGE).matchAll(/from '@\/(components\/[\w-]+)'/g)]
  .map((m) => `${m[1]}.tsx`)
  .filter((path) => path !== 'components/stats.tsx')

/** The `eur` and `eurSigned` calls of a source, each with its whole argument list. */
function euroCalls(source: string): string[] {
  return [...source.matchAll(/\beur(?:Signed)?\(/g)].map((match) => {
    let depth = 1
    let end = match.index + match[0].length
    while (depth > 0 && end < source.length) {
      if (source[end] === '(') depth++
      if (source[end] === ')') depth--
      end++
    }
    return source.slice(match.index, end)
  })
}

test('the Activity screen writes every euro amount to the cent', () => {
  const rounded = [PAGE, ...components, 'lib/levy-words.ts'].flatMap((path) =>
    euroCalls(read(path))
      .filter((call) => !/,\s*2\s*\)$/.test(call))
      .map((call) => `${path}: ${call}`),
  )
  assert.deepEqual(rounded, [])
})
