import type { CalendarDate } from '@abacus/kernel'
import type { Executor } from '@abacus/platform'
import type { HistoricalPrice } from './sources.ts'

/** A stored close: what one instrument was worth at the end of one day. */
export interface Close {
  quotedOn: CalendarDate
  price: string
}

/** A price is never negative: one that is says its source answered something else. */
export function refuseNegative(price: string): void {
  if (!(Number(price) >= 0)) throw new RangeError('A price is never negative')
}

/**
 * Whether the shared history behind that instrument goes back far enough to be
 * one, as a condition of a query. Existence is the wrong question: every refresh
 * writes the close of the day it read, so a single row would pass for a year of
 * history and the backfill would never run.
 */
export const historyOf = (sql: Executor, instrumentId: ReturnType<Executor> | string) => sql`
  exists (
    select 1 from market.instrument_price
    where instrument_id = ${instrumentId} and quoted_on < current_date - 30
  )
`

export async function hasPriceHistory(sql: Executor, instrumentId: string): Promise<boolean> {
  const [row] = await sql<[{ deep: boolean }]>`select ${historyOf(sql, instrumentId)} as deep`
  return row.deep
}

/** A whole series at once: one statement per instrument, not one per day. All of it, or nothing. */
export async function insertCloses(
  sql: Executor,
  instrumentId: string,
  history: readonly HistoricalPrice[],
): Promise<void> {
  if (history.length === 0) return
  for (const { price } of history) refuseNegative(price)
  const rows = history.map(({ quotedOn, price }) => ({ instrumentId, quotedOn, price }))
  await sql`
    insert into market.instrument_price ${sql(rows, 'instrumentId', 'quotedOn', 'price')}
    on conflict (instrument_id, quoted_on) do update set price = excluded.price
  `
}

/** Every stored close of one instrument, oldest first. */
export async function listCloses(sql: Executor, instrumentId: string): Promise<Close[]> {
  return await sql<Close[]>`
    select quoted_on, price from market.instrument_price
    where instrument_id = ${instrumentId}
    order by quoted_on
  `
}

/** The last close at or before a day: what "that day's rate" means on a weekend. */
export async function closeOnOrBefore(
  sql: Executor,
  instrumentId: string,
  day: CalendarDate,
): Promise<Close | undefined> {
  const [row] = await sql<Close[]>`
    select quoted_on, price from market.instrument_price
    where instrument_id = ${instrumentId} and quoted_on <= ${day}
    order by quoted_on desc limit 1
  `
  return row
}
