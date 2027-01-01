import { currency, epochMsOf } from '@abacus/kernel'
import { clock, type Executor } from '@abacus/platform'
import { hasPriceHistory, historyOf, insertCloses, refuseNegative } from './closes.ts'
import { type Instrument, nameFromReference } from './instruments.ts'
import { eurRatesFor, inEuros, PIVOT, rateOn, toEurSeries } from './rates.ts'
import {
  CLOSED_FRESHNESS_MS,
  type Fetcher,
  FRESHNESS_MS,
  fetchHistory,
  fetchQuote,
  type HistoryFetcher,
  type Quote,
} from './sources.ts'

type RefreshCandidate = Pick<
  Instrument,
  'id' | 'kind' | 'priceSource' | 'priceSourceRef' | 'name' | 'currency'
> & {
  /** When we last asked, which is what the freshness bound reads. */
  fetchedAt: Date | null
  /** Null when never fetched; false buys the longer closed-market bound. */
  marketOpen: boolean | null
  /** Whether its history was there as this refresh started. */
  hasHistory: boolean
}

/**
 * Brings the prices of these instruments up to date, within the freshness
 * bound of each source, and never gets in the way of the read that called it:
 * a network failure, a rate limit or a source changing its shape all leave the
 * stored price in place. A stale price shown with its hour beats a page that
 * fails, so this function refuses nothing.
 *
 * There is no scheduler anywhere, on purpose. An hourly job would refresh at
 * night and be an hour stale exactly when a screen opens; refreshing on read
 * is fresh precisely when someone is looking. The caller names the instruments:
 * the shared table is never refreshed wholesale on someone's behalf.
 *
 * It asks the sources: never call it inside a transaction.
 */
export async function refreshQuotes(
  sql: Executor,
  instrumentIds: readonly string[],
  sources: { quote?: Fetcher | undefined; history?: HistoryFetcher | undefined } = {},
): Promise<void> {
  if (instrumentIds.length === 0) return
  const { quote = fetchQuote, history = fetchHistory } = sources
  const candidates = await sql<RefreshCandidate[]>`
    select i.id, i.kind, i.price_source, i.price_source_ref, i.name, i.currency, q.fetched_at, q.market_open,
           ${historyOf(sql, sql`i.id`)} as has_history
    from market.instrument i
    left join market.instrument_quote q on q.instrument_id = i.id
    where i.id in ${sql([...instrumentIds])}
  `
  await Promise.all(candidates.map((candidate) => refresh(sql, candidate, quote, history)))
}

async function refresh(
  sql: Executor,
  candidate: RefreshCandidate,
  fetcher: Fetcher,
  history: HistoryFetcher,
): Promise<void> {
  // The spot quote first: it is what names the currency the venue quotes
  // in, which a foreign backfill needs before it can convert anything.
  let quote: Quote | null = null
  if (!isFresh(candidate)) {
    try {
      quote = await fetcher(candidate.priceSource, candidate.priceSourceRef)
    } catch {
      // Deliberately silent: the caller is a read, and the stored price stands.
    }
  }
  // Within the freshness bound the quote is not refetched, so the venue's
  // currency is read back from the instrument, where it was learnt.
  const quotedIn = (quote?.currency ?? candidate.currency).toUpperCase()

  // The backfill is checked outside the freshness bound: a fresh spot
  // price says nothing about whether the year behind it was ever fetched.
  // (Today's close cannot fake a backfill: a history is looked for a month
  // back.) A foreign history converts close by close, each day at its own
  // rate: the whole year at today's rate would draw the currency's curve.
  // It waits for a first quote: until one was read, the instrument's currency
  // is only the default, and dollars would be stored as euros.
  // One that was missing is looked for again: another read may have just filled it.
  const unitKnown = quote !== null || candidate.fetchedAt !== null
  try {
    if (unitKnown && !candidate.hasHistory && !(await hasPriceHistory(sql, candidate.id))) {
      const past = await history(candidate.priceSource, candidate.priceSourceRef)
      const from = currency(quotedIn)
      const stored = from === PIVOT ? past : toEurSeries(past, await eurRatesFor(sql, from, history), from)
      await insertCloses(sql, candidate.id, stored)
    }
  } catch {
    // No history is a missing curve, not a broken page.
  }

  if (!quote) return
  try {
    // What the source says it is, before anything can go wrong with the
    // price: this is how an instrument stored before the nature existed
    // gets typed, and how a source correcting itself is followed.
    if (quote.kind && quote.kind !== candidate.kind)
      await sql`update market.instrument set kind = ${quote.kind} where id = ${candidate.id}`
    // Its name too, which only its source gives: without one, its reference.
    const name = quote.name ?? nameFromReference(candidate.priceSourceRef)
    if (name !== candidate.name)
      await sql`update market.instrument set name = ${name} where id = ${candidate.id}`
    const day = quote.quotedAt.toISOString().slice(0, 10)
    // Stored prices are EUR counter-values by construction, whatever the
    // venue quotes in: every read of them (positions, curve) stays a plain
    // multiplication. No rate for the day leaves the stored price standing.
    const price =
      quotedIn === PIVOT ? quote.price : inEuros(quote.price, await rateOn(sql, quotedIn, day, history))
    await storeQuote(sql, candidate.id, { ...quote, price })
    await insertCloses(sql, candidate.id, [{ quotedOn: day, price }])
    // The venue's own currency, learnt from the quote: what lets the next
    // pass convert a backfill without refetching, and a screen say
    // "quoted in USD".
    if (quotedIn !== candidate.currency)
      await sql`update market.instrument set currency = ${quotedIn} where id = ${candidate.id}`
  } catch {
    // Deliberately silent: the caller is a read, and the stored price stands.
  }
}

function isFresh({ fetchedAt, marketOpen, priceSource }: RefreshCandidate): boolean {
  if (!fetchedAt) return false
  const bound = marketOpen === false ? CLOSED_FRESHNESS_MS : FRESHNESS_MS[priceSource]
  return epochMsOf(clock.now()) - fetchedAt.getTime() < bound
}

/** One row per instrument, overwritten: only the latest known price is kept, in euros. */
async function storeQuote(
  sql: Executor,
  instrumentId: string,
  { price, quotedAt, marketOpen }: Pick<Quote, 'price' | 'quotedAt' | 'marketOpen'>,
): Promise<void> {
  refuseNegative(price)
  await sql`
    insert into market.instrument_quote (instrument_id, price, currency, quoted_at, fetched_at, market_open)
    values (${instrumentId}, ${price}, ${PIVOT}, ${quotedAt}, now(), ${marketOpen})
    on conflict (instrument_id) do update
      set price = excluded.price,
          currency = excluded.currency,
          quoted_at = excluded.quoted_at,
          fetched_at = excluded.fetched_at,
          market_open = excluded.market_open
  `
}
