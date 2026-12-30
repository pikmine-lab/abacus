import {
  amountOf,
  type CalendarDate,
  type Currency,
  convert,
  currency,
  daysBetween,
  money,
  parseCalendarDate,
  type Rate,
  round,
} from '@abacus/kernel'
import { type Executor, Refusal } from '@abacus/platform'
import { type Close, closeOnOrBefore, hasPriceHistory, insertCloses, listCloses } from './closes.ts'
import { upsertInstrument } from './instruments.ts'
import { fetchHistory, type HistoricalPrice, type HistoryFetcher } from './sources.ts'

/** What every rate converts into, and every stored price is said in. */
export const PIVOT = currency('EUR')

/**
 * FX pairs quote Monday to Friday, so a close up to three days old still is
 * "the rate of that day" (a Sunday reads Friday's close) without asking the
 * source again.
 */
const WEEKEND_GAP_DAYS = 3

/**
 * Past that, the stored history simply does not cover the asked day. One
 * refetch is attempted; a close still further away than this is not that
 * day's rate, and writing a movement with it would be a silent lie.
 */
const MAX_GAP_DAYS = 7

const CODE = /^[A-Za-z]{3}$/

function foreignCurrency(code: string): Currency {
  const from = CODE.test(code) ? currency(code) : PIVOT
  if (from === PIVOT)
    throw new Refusal(
      'bad_currency',
      `"${code}" is not a foreign currency code (three letters, not ${PIVOT})`,
    )
  return from
}

const pairReference = (from: Currency) => `${from}${PIVOT}=X`

/** The shared instrument behind one pair, once a close of it was read: one more quoted thing nobody owns. */
async function storedPair(sql: Executor, from: Currency): Promise<string | undefined> {
  const [pair] = await sql<{ id: string }[]>`
    select id from market.instrument
    where price_source = 'yahoo' and price_source_ref = ${pairReference(from)}
  `
  return pair?.id
}

/**
 * Asks the source for a year of closes and keeps them. The pair is created with
 * its first closes and not before: a code nobody quotes leaves nothing behind.
 */
async function backfillPair(sql: Executor, from: Currency, history: HistoryFetcher): Promise<void> {
  const closes = await history('yahoo', pairReference(from))
  if (closes.length === 0) return
  const pair = await upsertInstrument(sql, {
    kind: 'currency',
    priceSource: 'yahoo',
    priceSourceRef: pairReference(from),
    name: `${from}/${PIVOT}`,
    symbol: from,
    currency: PIVOT,
  })
  await insertCloses(sql, pair.id, closes)
}

async function storedRate(sql: Executor, from: Currency, on: CalendarDate): Promise<Rate | null> {
  const pair = await storedPair(sql, from)
  const close = pair && (await closeOnOrBefore(sql, pair, on))
  return close ? { from, to: PIVOT, value: close.price, on: close.quotedOn } : null
}

function dayOf(on: string): CalendarDate {
  const day = parseCalendarDate(on)
  if (!day) throw new Refusal('bad_day', `"${on}" is not a day of the calendar, written YYYY-MM-DD`)
  return day
}

/**
 * The EUR rate of one foreign currency on one day, from the same machinery
 * that prices securities: a pair is backfilled with a year of daily closes on
 * first use and looked up locally after that. The rate of a non-trading day is
 * the last close before it, and `on` says which day that was.
 *
 * Unlike a portfolio read, this feeds a declaration: a movement written with a
 * rate from another month would be a silent lie, so no rate is refused with
 * `no_exchange_rate`, with the way out (declare the euro amount directly) in
 * the message. A code that is no foreign currency is refused with `bad_currency`.
 *
 * It may ask the source: never call it inside a transaction.
 */
export async function rateOn(
  sql: Executor,
  currency: string,
  on: string,
  history: HistoryFetcher = fetchHistory,
): Promise<Rate> {
  const from = foreignCurrency(currency)
  const day = dayOf(on)
  let rate = await storedRate(sql, from, day)
  if (!rate || daysBetween(rate.on, day) > WEEKEND_GAP_DAYS) {
    try {
      await backfillPair(sql, from, history)
    } catch {
      // The stored history gets its say below; only a gap too wide fails.
    }
    rate = await storedRate(sql, from, day)
  }
  if (!rate || daysBetween(rate.on, day) > MAX_GAP_DAYS)
    throw new Refusal(
      'no_exchange_rate',
      `No ${from}/${PIVOT} rate is known for ${on}: check the currency code, or give the euro amount directly`,
    )
  return rate
}

/**
 * The last rate stored at or before a day, however old, or null when none ever
 * was. For what is only displayed: a stale rate shown beats a broken page. It
 * never asks a source.
 */
export async function latestRate(sql: Executor, currency: string, on: string): Promise<Rate | null> {
  return await storedRate(sql, foreignCurrency(currency), dayOf(on))
}

/**
 * `latestRate` for several currencies at once, in one query: a currency with no
 * rate stored at or before that day is absent. Keyed by code, in upper case.
 */
export async function latestRates(
  sql: Executor,
  codes: readonly string[],
  on: string,
): Promise<Map<string, Rate>> {
  const day = dayOf(on)
  const pairs = new Map(codes.map(foreignCurrency).map((from) => [pairReference(from), from]))
  const closes = await sql<(Close & { reference: string })[]>`
    select i.price_source_ref as reference, last.quoted_on, last.price
    from market.instrument i
    cross join lateral (
      select p.quoted_on, p.price from market.instrument_price p
      where p.instrument_id = i.id and p.quoted_on <= ${day}
      order by p.quoted_on desc limit 1
    ) last
    where i.price_source = 'yahoo' and i.price_source_ref = any(${[...pairs.keys()]})
  `
  return new Map(
    closes.map(({ reference, quotedOn, price }) => {
      const from = pairs.get(reference)!
      return [from, { from, to: PIVOT, value: price, on: quotedOn }]
    }),
  )
}

/**
 * Brings up to date the rates of the currencies whose last one is more than
 * three days old, or was never read. It refuses nothing and does not fail: what
 * is no foreign currency is skipped, and when the source fails, the stored rates
 * stand and nothing more is asked.
 *
 * It may ask the source: never call it inside a transaction.
 */
export async function refreshRates(
  sql: Executor,
  codes: readonly string[],
  on: string,
  history: HistoryFetcher = fetchHistory,
): Promise<void> {
  const day = parseCalendarDate(on)
  if (!day) return
  const foreign = [...new Set(codes.filter((code) => CODE.test(code)).map(currency))].filter(
    (from) => from !== PIVOT,
  )
  const stored = await latestRates(sql, foreign, day)
  const stale = foreign
    .map((from) => ({ from, quotedOn: stored.get(from)?.on }))
    .filter(({ quotedOn }) => !quotedOn || daysBetween(quotedOn, day) > WEEKEND_GAP_DAYS)
    // The most recently quoted first: a pair the source stopped quoting fails
    // last, and keeps no other one waiting.
    .toSorted((a, b) => (b.quotedOn ?? '').localeCompare(a.quotedOn ?? ''))
  for (const { from } of stale) {
    try {
      await backfillPair(sql, from, history)
    } catch {
      return
    }
  }
}

/** The plain decimal text of a number, which JavaScript may write with an exponent. */
function plain(value: number): string {
  return value.toLocaleString('en', { useGrouping: false, maximumFractionDigits: 20 })
}

/** Euros of a foreign amount at a given rate, rounded to the cent like any movement. */
export function toEur(amount: number, rate: Rate): number {
  if (!Number.isFinite(amount)) return amount
  return Number(amountOf(round(convert(money(plain(amount), rate.from), rate))))
}

/** Euros of a foreign price at a given rate, exact: a price has more decimals than an amount. */
export function inEuros(price: string, rate: Rate): string {
  return amountOf(convert(money(plain(Number(price)), rate.from), rate))
}

/**
 * Every stored close of one pair, backfilled on first use: what a whole price
 * history converts against, one lookup instead of one query per day.
 */
export async function eurRatesFor(
  sql: Executor,
  from: Currency,
  history: HistoryFetcher = fetchHistory,
): Promise<Close[]> {
  const pair = await storedPair(sql, from)
  if (!pair || !(await hasPriceHistory(sql, pair))) await backfillPair(sql, from, history)
  const filled = pair ?? (await storedPair(sql, from))
  return filled ? await listCloses(sql, filled) : []
}

/**
 * A foreign price series converted close by close: each day at its own rate
 * (the last pair close at or before it, weekend bound included), because a
 * year of USD closes at today's rate would draw the dollar's curve, not the
 * holding's. A day without a rate is skipped: a missing point beats a wrong
 * one.
 */
export function toEurSeries(
  closes: readonly HistoricalPrice[],
  rates: readonly Close[],
  from: Currency,
): HistoricalPrice[] {
  const byDay = rates.toSorted((a, b) => (a.quotedOn < b.quotedOn ? -1 : 1))
  return closes
    .toSorted((a, b) => (a.quotedOn < b.quotedOn ? -1 : 1))
    .flatMap(({ quotedOn, price }) => {
      const day = parseCalendarDate(quotedOn)
      const rate = day && byDay.findLast((r) => r.quotedOn <= day)
      if (!day || !rate || daysBetween(rate.quotedOn, day) > WEEKEND_GAP_DAYS) return []
      return [{ quotedOn, price: inEuros(price, { from, to: PIVOT, value: rate.price, on: rate.quotedOn }) }]
    })
}
