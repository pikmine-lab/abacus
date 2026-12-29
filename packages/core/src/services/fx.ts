import { type HistoryFetcher, latestRate, type Rate, rateOn } from '@abacus/market'
import { Refusal } from '@abacus/platform'
import { db, type Executor } from '../db/client.ts'
import { DomainError } from '../domain/errors.ts'
import { today } from '../domain/period.ts'

export { toEur } from '@abacus/market'

/** A rate a gesture will convert at: a foreign currency, on a day. */
export interface RateNeed {
  currency: string
  on: string
}

/**
 * The rates a gesture read before its transaction, asked for where it converts.
 * A rate that could not be read is refused there and not before, so what the
 * gesture checks first still answers first.
 */
export type Rates = (currency: string, on: string) => Rate

/** For a gesture that only writes euros; and the answer to any rate nobody read. */
export const NO_RATES: Rates = (currency, on) => {
  throw new DomainError(
    'no_exchange_rate',
    `The ${currency}/EUR rate of ${on} was not read before writing: try again, or give the euro amount directly`,
  )
}

/** Has no close to give, which leaves the stored ones to answer. */
const NO_SOURCE: HistoryFetcher = async () => []

const keyOf = (currency: string, on: string) => `${currency.toUpperCase()} ${on}`

/**
 * Reads what a gesture will convert at, before it opens its transaction: a
 * source can take seconds to answer, and a transaction waiting for it would
 * keep its locks and its connection all that time. The closes read stay stored
 * whatever becomes of the gesture: they are public data.
 *
 * It never refuses: a refusal is kept for whoever asks for that rate. It is
 * kept as the old services expect it, because a batch declaration catches a
 * DomainError line by line, and any other error would stop it halfway, its
 * first lines already recorded.
 *
 * One need at a time: two needs of one pair would otherwise both ask the
 * source for the same closes. Once a rate is refused, the source is not asked
 * again: the gesture will be refused, and a source that is down would make the
 * person wait for each of the others. Those are read from what is stored.
 */
export async function readRates(needs: readonly RateNeed[], history?: HistoryFetcher): Promise<Rates> {
  const read = new Map<string, Rate | DomainError>()
  let source = history
  for (const { currency, on } of needs) {
    const key = keyOf(currency, on)
    if (read.has(key)) continue
    try {
      read.set(key, await rateOn(db(), currency, on, source))
    } catch (e) {
      if (!(e instanceof Refusal)) throw e
      read.set(key, new DomainError(e.code, e.message))
      source = NO_SOURCE
    }
  }
  return (currency, on) => {
    const rate = read.get(keyOf(currency, on))
    if (rate instanceof DomainError) throw rate
    return rate ?? NO_RATES(currency, on)
  }
}

/**
 * The latest known rate, for forecast sums (committed monthly cost, what a
 * recurring line is worth per month). A forecast re-evaluates with the market,
 * unlike a movement which freezes; and it feeds a read, so a stale rate shown
 * beats a broken page: this falls back to whatever close is stored, and only
 * answers null when nothing was ever fetched for the pair.
 */
export async function eurRateLatest(
  tx: Executor,
  currency: string,
  history?: HistoryFetcher,
): Promise<Rate | null> {
  const now = today()
  try {
    return await rateOn(tx, currency, now, history)
  } catch (e) {
    if (!(e instanceof Refusal)) throw e
    return await latestRate(tx, currency, now)
  }
}
