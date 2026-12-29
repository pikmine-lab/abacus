import { type HistoryFetcher, latestRate, type Rate, rateOn } from '@abacus/market'
import { inTransaction, Refusal } from '@abacus/platform'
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

/**
 * A transaction asked for a rate nobody read before it opened: what the gesture
 * works on changed in between. It says nothing about the rate itself, which may
 * well exist, so it is not `no_exchange_rate`. writeAtRates reads that rate and
 * starts the gesture again; whoever opened a transaction of their own gets it.
 */
class RateNotRead extends DomainError {
  readonly need: RateNeed

  constructor(need: RateNeed) {
    super(
      'rate_not_read',
      `The ${need.currency}/EUR rate of ${need.on} was not read before writing: read the data again, it just changed`,
    )
    this.need = need
  }
}

/** For a gesture that only writes euros; and the answer to any rate nobody read. */
export const NO_RATES: Rates = (currency, on) => {
  throw new RateNotRead({ currency, on })
}

/** What was read so far, a refusal being kept for whoever asks for that rate. */
type Known = Map<string, Rate | DomainError>

const keyOf = (currency: string, on: string) => `${currency.toUpperCase()} ${on}`

/** Has no close to give, which leaves the stored ones to answer. */
const NO_SOURCE: HistoryFetcher = async () => []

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
 * person wait for each of the others. Those are read from what is stored, and
 * the ones it does not hold stay unread: nobody asked whether they exist.
 */
export async function readRates(
  needs: readonly RateNeed[],
  history?: HistoryFetcher,
  known: Known = new Map(),
): Promise<Rates> {
  let source = history
  for (const { currency, on } of needs) {
    const key = keyOf(currency, on)
    if (known.has(key)) continue
    try {
      known.set(key, await rateOn(db(), currency, on, source))
    } catch (e) {
      if (!(e instanceof Refusal)) throw e
      if (source === NO_SOURCE && e.code === 'no_exchange_rate') continue
      known.set(key, new DomainError(e.code, e.message))
      source = NO_SOURCE
    }
  }
  return (currency, on) => {
    const rate = known.get(keyOf(currency, on))
    if (rate instanceof DomainError) throw rate
    return rate ?? NO_RATES(currency, on)
  }
}

/**
 * How many times a gesture may start again. Of several confirmations of one
 * commitment sent at once, the last one starts again once per confirmation
 * before it: this leaves room for a year of late months, and more. Its rates
 * being stored by then, starting again costs a few queries.
 */
const REPLAYS = 20

/**
 * Runs a gesture that converts, in one transaction, at rates read before it.
 *
 * `needs` says what the gesture will convert at, read without a lock. When what
 * it read changed before the transaction, the transaction asks for a rate
 * nobody read: it is cancelled whole, the rate is read, and the gesture starts
 * again in a new transaction, from the data as it is now. Only that starts it
 * again, whichever error comes out: a gesture that went on without the rate and
 * refused something later starts again too. A refusal is final when no rate was
 * left unread, the one of a currency nobody quotes included.
 *
 * `write` may therefore run several times: everything it does goes through its
 * transaction, and it leaves what it was given as it is.
 */
export async function writeAtRates<T>(
  needs: (sql: Executor) => readonly RateNeed[] | Promise<readonly RateNeed[]>,
  history: HistoryFetcher | undefined,
  write: (tx: Executor, rates: Rates) => Promise<T>,
): Promise<T> {
  const known: Known = new Map()
  let missing: RateNeed[] = []
  for (let replays = 0; ; replays++) {
    const read = await readRates([...missing, ...(await needs(db()))], history, known)
    // Noted when the rate is asked for, not read on the error that comes out:
    // the application layer translates the errors of this package on their way.
    const unread: RateNeed[] = []
    const rates: Rates = (currency, on) => {
      try {
        return read(currency, on)
      } catch (e) {
        if (e instanceof RateNotRead) unread.push(e.need)
        throw e
      }
    }
    try {
      return await inTransaction((tx) => write(tx, rates))
    } catch (e) {
      if (unread.length === 0 || replays === REPLAYS) throw e
      missing = unread
    }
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
