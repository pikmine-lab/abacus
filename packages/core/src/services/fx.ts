import { type HistoryFetcher, latestRate, type Rate, rateOn } from '@abacus/market'
import { Refusal } from '@abacus/platform'
import type { Executor } from '../db/client.ts'
import { DomainError } from '../domain/errors.ts'
import { today } from '../domain/period.ts'

export { toEur } from '@abacus/market'

/**
 * The EUR rate of a foreign currency on a day, as the old services expect it
 * refused: a batch declaration catches a DomainError line by line, and any
 * other error would stop it halfway, its first lines already recorded.
 */
export async function eurRateOn(
  tx: Executor,
  currency: string,
  on: string,
  history?: HistoryFetcher,
): Promise<Rate> {
  try {
    return await rateOn(tx, currency, on, history)
  } catch (e) {
    if (e instanceof Refusal) throw new DomainError(e.code, e.message)
    throw e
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
