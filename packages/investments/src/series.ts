import {
  add,
  addDays,
  type CalendarDate,
  compare,
  compareQuantities,
  monthOf,
  type Quantity,
  subtract,
  times,
} from '@abacus/kernel'
import { NONE, NOTHING, read, toCents } from './cents.ts'
import { compareTexts, moved, type Trade } from './cost.ts'

/**
 * What is held was worth day by day, and how a portfolio moved over a window.
 */

/** The closes of an asset, in euros, oldest first: a price for each day there is one. */
export interface Closes {
  days: readonly CalendarDate[]
  prices: readonly string[]
}

/** The day after the window is never computed: the calendar ends with the year 9999, and a window may too. */
function daysOf({ from, to }: { from: CalendarDate; to: CalendarDate }): CalendarDate[] {
  if (from > to) return []
  const days = [from]
  for (let day = from; day < to; ) {
    day = addDays(day, 1)
    days.push(day)
  }
  return days
}

function byAsset(trades: readonly Trade[]): Map<string, Trade[]> {
  const assets = new Map<string, Trade[]>()
  for (const trade of trades) {
    const line = assets.get(trade.assetId)
    if (line) line.push(trade)
    else assets.set(trade.assetId, [trade])
  }
  return assets
}

/**
 * What everything held was worth at the end of each day of the window, both ends
 * included, to the cent.
 *
 * A day without a close keeps the last one known: a market shut on Sunday has
 * not lost its value. Before the first close, the oldest one is carried
 * backwards, even from after the window: what was bought before its history
 * starts was not worth zero, and drawing it so would show a climb that never
 * happened. An asset without a close counts for nothing. One that only has a
 * price typed by hand is given it as its only close, on any day.
 *
 * An asset is counted whole, over all the accounts of `trades`, and not at all
 * while that quantity is not above zero.
 */
export function worthByDay(
  trades: readonly Trade[],
  closes: ReadonlyMap<string, Closes>,
  window: { from: CalendarDate; to: CalendarDate },
): string[] {
  const days = daysOf(window)
  // By how much the whole changes each day: an asset moves on few of them, and only those are computed.
  const changes = days.map(() => NOTHING)
  for (const [assetId, traded] of byAsset(trades)) {
    const known = closes.get(assetId)
    if (!known || known.days.length === 0) continue
    // Their days are enough: nothing here depends on which came first within one.
    const line = traded.sort((a, b) => compareTexts(a.operatedOn, b.operatedOn))
    let held: Quantity = NONE
    let worth = NOTHING
    let [nextTrade, close] = [0, 0]
    days.forEach((day, n) => {
      let moves = false
      for (; nextTrade < line.length && line[nextTrade]!.operatedOn <= day; nextTrade++) {
        held = moved(held, line[nextTrade]!)
        moves = true
      }
      for (; close + 1 < known.days.length && known.days[close + 1]! <= day; close++) moves = true
      if (!moves) return
      const now = compareQuantities(held, NONE) > 0 ? times(read(known.prices[close]!), held) : NOTHING
      changes[n] = add(changes[n]!, subtract(now, worth))
      worth = now
    })
  }
  let total = NOTHING
  return changes.map((change) => {
    total = add(total, change)
    return toCents(total)
  })
}

/** One day of a portfolio. */
export interface ValuationDay {
  day: CalendarDate
  /** Cash and holdings. */
  value: string
  /** Without the cash. Zero while nothing held has a price: what has none counts for nothing. */
  holdings: string
  /** What had been put in by then, net of what was taken out. */
  contributions: string
  /** The value less the contributions: dividends and fees are in it, they went through the cash. */
  performance: string
}

/** How a portfolio moved over a window, for a reader who should not have to add up a year of days. */
export interface ValuationHistory {
  from: CalendarDate
  to: CalendarDate
  /** What one milestone covers. */
  step: 'day' | 'month'
  start: ValuationDay
  end: ValuationDay
  /** The best and the worst performance of every day, not of the milestones alone. */
  high: ValuationDay
  low: ValuationDay
  milestones: ValuationDay[]
}

/** The most milestones by day; beyond it they go by month. */
const DAILY_LIMIT = 45

/**
 * From every day of the window, in order: at least one. The milestone of a month
 * is its last day, or the last one there is. A tie keeps the first day a high or
 * a low was reached.
 */
export function historyOf(days: readonly ValuationDay[]): ValuationHistory {
  const [start, end] = [days[0], days.at(-1)]
  if (!start || !end) throw new RangeError('A history has at least one day')
  const step = days.length <= DAILY_LIMIT ? 'day' : 'month'
  const closesMonth = ({ day }: ValuationDay, n: number) => {
    const next = days[n + 1]
    return !next || monthOf(next.day) !== monthOf(day)
  }
  const against = (a: ValuationDay, b: ValuationDay) => compare(read(a.performance), read(b.performance))
  return {
    from: start.day,
    to: end.day,
    step,
    start,
    end,
    high: days.reduce((best, day) => (against(day, best) > 0 ? day : best)),
    low: days.reduce((worst, day) => (against(day, worst) < 0 ? day : worst)),
    milestones: step === 'day' ? [...days] : days.filter(closesMonth),
  }
}
