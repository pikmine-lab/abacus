import type { CalendarDate } from '@abacus/kernel'
import type { Executor } from '@abacus/platform'

/*
 * What the stored prices say, in euros, for who holds or follows instruments.
 * Nothing here asks a source: what was never fetched is absent, and a caller
 * that wants it fresh refreshes it before. So these may be called inside a
 * transaction.
 */

/** The last known price of each of these instruments, with its hour; one never priced is absent. */
export async function quotesOf(
  sql: Executor,
  instrumentIds: readonly string[],
): Promise<Map<string, { price: string; quotedAt: Date }>> {
  const rows = await sql<{ instrumentId: string; price: string; quotedAt: Date }[]>`
    select instrument_id, price, quoted_at from market.instrument_quote
    where instrument_id = any(${[...instrumentIds]}::uuid[])
  `
  return new Map(rows.map(({ instrumentId, price, quotedAt }) => [instrumentId, { price, quotedAt }]))
}

/**
 * The closes of each of these instruments up to that day, oldest first: a day
 * and a price at the same place in both lists. One that has no close that old
 * gives its first close alone, so that what was held before its history starts
 * is still worth something. One without any close is absent.
 */
export async function closesOf(
  sql: Executor,
  instrumentIds: readonly string[],
  to: CalendarDate,
): Promise<Map<string, { days: CalendarDate[]; prices: string[] }>> {
  // One row per instrument rather than one per close: years of closes for
  // hundreds of instruments cost more to hand over row by row than to read.
  const rows = await sql<{ instrumentId: string; days: CalendarDate[]; prices: string[] }[]>`
    select p.instrument_id,
           array_agg(p.quoted_on order by p.quoted_on) as days,
           array_agg(p.price order by p.quoted_on) as prices
    from (
      select instrument_id, min(quoted_on) as quoted_on from market.instrument_price
      where instrument_id = any(${[...instrumentIds]}::uuid[])
      group by instrument_id
    ) first
    join market.instrument_price p
      on p.instrument_id = first.instrument_id and p.quoted_on <= greatest(${to}::date, first.quoted_on)
    group by p.instrument_id
  `
  return new Map(rows.map(({ instrumentId, days, prices }) => [instrumentId, { days, prices }]))
}

/**
 * The prices of one instrument, oldest first: the days between two dates, both
 * included, or the last days that end on its latest known price, or all of them.
 */
export async function priceHistory(
  sql: Executor,
  instrumentId: string,
  window?: { from: CalendarDate; to: CalendarDate } | { lastDays: number },
): Promise<{ day: CalendarDate; price: string }[]> {
  const within =
    window === undefined
      ? sql``
      : 'lastDays' in window
        ? sql`and quoted_on > (
            select max(quoted_on) from market.instrument_price where instrument_id = ${instrumentId}
          ) - ${window.lastDays}::int`
        : sql`and quoted_on between ${window.from} and ${window.to}`
  return await sql<{ day: CalendarDate; price: string }[]>`
    select quoted_on as day, price from market.instrument_price
    where instrument_id = ${instrumentId} ${within}
    order by quoted_on
  `
}
