import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { db } from '@abacus/platform'

/** What the driver asks on each connection it opens, once, whatever the read is. */
const OF_THE_DRIVER = /\bpg_catalog\.pg_type\b/

/** What `read` answers, and the text of each query it sent, on whichever connection. */
async function watched(read: () => Promise<unknown>): Promise<{ answer: unknown; sent: string[] }> {
  const { options } = db()
  const { debug } = options
  const sent: string[] = []
  options.debug = (_connection, query) => {
    if (!OF_THE_DRIVER.test(query)) sent.push(query.replace(/\s+/g, ' ').trim())
  }
  try {
    return { answer: await read(), sent }
  } finally {
    options.debug = debug
  }
}

/**
 * For the tests of the queries: refuses, with `query_count_grows`, a read whose
 * number of queries changes when it goes through ten times the rows. The
 * message gives the queries whose own number changed.
 *
 * - `read` calls the entry, for the person the rows belong to.
 * - `add` writes the rows numbered `from` to `to`, both included, which
 *   `generate_series` takes as they are. It is called twice, for the first
 *   `rows`, then for those missing to have ten times as many. They have to be
 *   what the answer is made of: when it stays the same, nothing was proven, and
 *   the refusal is `query_count_unproven`.
 *
 * Every query sent to the database during the read counts, so nothing else may
 * use it meanwhile.
 */
export async function assertSameQueryCount(
  read: () => Promise<unknown>,
  add: (from: number, to: number) => Promise<void>,
  rows = 10,
): Promise<void> {
  await add(1, rows)
  const few = await watched(read)
  await add(rows + 1, rows * 10)
  const many = await watched(read)

  assert.ok(
    !isDeepStrictEqual(few.answer, many.answer),
    `query_count_unproven: the answer is the same on ${rows} rows and on ${rows * 10}. Add rows this read goes through, for the person it is called for.`,
  )
  const times = (sent: string[], query: string) => sent.filter((other) => other === query).length
  const changed = [...new Set([...few.sent, ...many.sent])]
    .map((query) => ({ query, before: times(few.sent, query), after: times(many.sent, query) }))
    .filter(({ before, after }) => before !== after)
    .map(({ query, before, after }) => `\n  ${before} then ${after} times: ${query}`)
  assert.ok(
    few.sent.length === many.sent.length,
    `query_count_grows: ${few.sent.length} queries on ${rows} rows, ${many.sent.length} on ${rows * 10}. Read the rows of a collection in one query, by the list of their ids.${changed.join('')}`,
  )
}
