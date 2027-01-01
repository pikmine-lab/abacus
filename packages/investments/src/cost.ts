import {
  add,
  addQuantities,
  type CalendarDate,
  compareQuantities,
  type Money,
  perUnit,
  type Quantity,
  quantity,
  quantityText,
  shareOf,
  subtract,
  subtractQuantities,
  times,
} from '@abacus/kernel'
import { NONE, NOTHING, read, toCents } from './cents.ts'

/**
 * What is held and what it cost, from the operations alone. A line is an asset
 * on an account: its cost is the history of what that account bought, so two
 * accounts holding the same asset never share one.
 *
 * The average cost is the weighted one (PMP, the French tax rule, and what a
 * broker shows). It is no division of totals: buy 10 at 100, sell 5, buy 5 at
 * 200, and a unit costs 150, where dividing everything paid by everything bought
 * says 133.33. So the operations are walked in order. A purchase adds its
 * quantity and its amount, order fees included; a sale keeps the average and
 * takes its share out of the cost.
 */

/** A purchase or a sale. Quantities and amounts are decimal texts, above zero. */
export interface Trade {
  id: string
  accountId: string
  assetId: string
  type: 'buy' | 'sell'
  quantity: string
  amount: string
  operatedOn: CalendarDate
  /**
   * When it was recorded, compared as a text: in UTC, and written the same way
   * on every trade. A text because a `Date` loses the microseconds, which are
   * what tells apart two operations of one batch.
   */
  recordedAt: string
}

/** What is left of an asset on an account. */
export interface Holding {
  accountId: string
  assetId: string
  /** With eight decimals, as the average cost of one unit. */
  quantity: string
  averageCost: string
  /** To the cent, like the value and the gain. */
  costBasis: string
  /** Null when no price is known: nothing is valued by guesswork. */
  value: string | null
  /** The value less the cost before either is rounded, so not always the difference of the two. */
  gain: string | null
}

/** Days, moments and ids, as Postgres orders them, and not as a language does. */
export const compareTexts = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** What is held once a trade is done. */
export const moved = (held: Quantity, { type, quantity: text }: Trade): Quantity =>
  type === 'buy' ? addQuantities(held, quantity(text)) : subtractQuantities(held, quantity(text))

/** The places the trades of each line have in a list. */
function placesByLine(trades: readonly Trade[]): number[][] {
  const lines = new Map<string, number[]>()
  trades.forEach(({ accountId, assetId }, place) => {
    const line = `${accountId} ${assetId}`
    const places = lines.get(line)
    if (places) places.push(place)
    else lines.set(line, [place])
  })
  return [...lines.values()]
}

/** Each line in order, in the order they were first traded. */
function linesOf(trades: readonly Trade[]): Trade[][] {
  const ordered = inOrder(trades)
  return placesByLine(ordered).map((places) => places.map((place) => ordered[place]!))
}

/**
 * The trades of one line. Nothing but a random identifier orders those of the
 * same day recorded at the same moment: when a sale there sells more than is held
 * by then, and the purchases recorded with it are enough to cover every sale, the
 * purchases go first. Any other order is kept: one that is possible, right or
 * not, since nothing tells which was meant, and one that no other order would
 * make possible.
 */
function purchasesFirstWhenShort(line: readonly Trade[]): Trade[] {
  const settled: Trade[] = []
  let held = NONE
  for (let start = 0; start < line.length; ) {
    const { operatedOn, recordedAt } = line[start]!
    let end = start
    let uncovered = false
    for (; line[end]?.operatedOn === operatedOn && line[end]?.recordedAt === recordedAt; end++) {
      held = moved(held, line[end]!)
      if (line[end]!.type === 'sell' && compareQuantities(held, NONE) < 0) uncovered = true
    }
    const together = line.slice(start, end)
    // What is held by now is the same in any order, and no sale goes lower once the purchases went first.
    const covers = compareQuantities(held, NONE) >= 0
    settled.push(
      ...(uncovered && covers
        ? [
            ...together.filter(({ type }) => type === 'buy'),
            ...together.filter(({ type }) => type === 'sell'),
          ]
        : together),
    )
    start = end
  }
  return settled
}

/**
 * By day, then by when they were recorded, then by identifier, except for what
 * `purchasesFirstWhenShort` puts back: every figure of this module follows it.
 */
export function inOrder(trades: readonly Trade[]): Trade[] {
  const ordered = [...trades].sort(
    (a, b) =>
      compareTexts(a.operatedOn, b.operatedOn) ||
      compareTexts(a.recordedAt, b.recordedAt) ||
      compareTexts(a.id, b.id),
  )
  for (const places of placesByLine(ordered)) {
    const line = purchasesFirstWhenShort(places.map((place) => ordered[place]!))
    places.forEach((place, rank) => {
      ordered[place] = line[rank]!
    })
  }
  return ordered
}

/** What a line comes to once all its trades are walked. */
function walk(line: readonly Trade[]): { held: Quantity; cost: Money } {
  let held = NONE
  let cost = NOTHING
  for (const trade of line) {
    const left = moved(held, trade)
    if (trade.type === 'buy') cost = add(cost, read(trade.amount))
    // Selling everything, or more than is held on inconsistent data, leaves nothing committed.
    else cost = compareQuantities(left, NONE) > 0 ? shareOf(cost, left, held) : NOTHING
    held = left
  }
  return { held, cost }
}

/**
 * One line per account and per asset still held at the end of that day, in the
 * order they were first traded. `prices` gives the price of one unit by asset,
 * in euros; an asset it does not name has none.
 */
export function holdingsOf(
  trades: readonly Trade[],
  prices: ReadonlyMap<string, string>,
  on: CalendarDate,
): Holding[] {
  return linesOf(trades.filter(({ operatedOn }) => operatedOn <= on)).flatMap((line) => {
    const { held, cost } = walk(line)
    if (compareQuantities(held, NONE) <= 0) return []
    const { accountId, assetId } = line[0]!
    const price = prices.get(assetId)
    const value = price === undefined ? null : times(read(price), held)
    return [
      {
        accountId,
        assetId,
        quantity: quantityText(held),
        averageCost: perUnit(cost, held),
        costBasis: toCents(cost),
        value: value && toCents(value),
        gain: value && toCents(subtract(value, cost)),
      },
    ]
  })
}

/**
 * The lowest quantity any of these lines ever gets to, operations to come
 * included; zero without an operation. Below zero, something is sold before it
 * is held, and every average cost after it would be nonsense. The last quantity
 * is not enough to tell: correcting a purchase down can uncover a later sale.
 */
export function lowestOf(trades: readonly Trade[]): string {
  let lowest: Quantity | null = null
  for (const line of linesOf(trades)) {
    let held = NONE
    for (const trade of line) {
      held = moved(held, trade)
      if (lowest === null || compareQuantities(held, lowest) < 0) lowest = held
    }
  }
  return quantityText(lowest ?? NONE)
}

/** What a quantity comes to at the price of one unit: the exact product, rounded once to the cent. */
export function totalOf(quantityText: string, unitPrice: string): string {
  return toCents(times(read(unitPrice), quantity(quantityText)))
}
