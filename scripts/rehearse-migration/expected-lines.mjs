// What a line of a portfolio comes to from its trades: once as the version
// before counted it, once as the new one should. Worked out here, and not by the
// module that computes it for the screens: that one is what a rehearsal checks.

import { integer, PARTS, rounded, sum, written } from './figures.mjs'

const DECIMALS = { quantity: 8, averageCost: 8, costBasis: 2, value: 2, gain: 2 }

/** Days, moments and ids, in the order Postgres gives them. */
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

/** By day, by moment, then by id, which is all there is to tell two of the same moment apart. */
export const inTurn = (a, b) =>
  byText(a.operatedOn, b.operatedOn) || byText(a.recordedAt, b.recordedAt) || byText(a.id, b.id)

export const quantityOf = (trades) =>
  sum(trades.map(({ type, quantity }) => (type === 'buy' ? quantity : -quantity)))

/**
 * What these trades leave once walked in that order, at that price: null when
 * nothing is held. A sale keeps the average cost, and takes its share out of the
 * cost, which stays a fraction until the end.
 */
export function leftBy(trades, price) {
  let held = 0n
  let [cost, over] = [0n, 1n]
  for (const trade of trades) {
    const left = held + quantityOf([trade])
    if (trade.type === 'buy') cost += trade.amount * over
    else [cost, over] = left > 0n ? [cost * left, over * held] : [0n, 1n]
    held = left
  }
  if (held <= 0n) return null
  const worth = price === null ? null : held * price
  return {
    quantity: { figure: held },
    averageCost: rounded(cost * PARTS, over * held),
    costBasis: rounded(cost, over),
    // A product and no division: no version ever missed it.
    value: worth === null ? null : { figure: rounded(worth, PARTS).figure },
    gain: worth === null ? null : rounded(worth * over - cost * PARTS, PARTS * over),
  }
}

/** These figures as a version says them. */
export const figuresSaid = (figures) =>
  Object.fromEntries(
    Object.entries(DECIMALS).map(([name, decimals]) => [
      name,
      figures[name] && written(figures[name].figure, decimals),
    ]),
  )

/**
 * Whether these figures are what the version before read. It divided at each
 * sale, and could land just under a half where the exact cost falls on it.
 */
export function reads(said, figures) {
  if (!said || !figures) return !said && !figures
  return Object.keys(DECIMALS).every((name) => {
    if (said[name] === null || figures[name] === null) return said[name] === figures[name]
    const { figure, halfway } = figures[name]
    const missed = figure - integer(said[name])
    return missed === 0n || (halfway === true && missed === (figure < 0n ? -1n : 1n))
  })
}

/**
 * The trades of a line, in turn, but for those recorded at the same moment: when
 * a sale there is short without the purchases beside it, and they cover it, they
 * come first. `turned` has the days where that changed the order, `together`
 * those of the other moments with both a purchase and a sale.
 */
export function coveredFirst(line) {
  const [trades, turned, together] = [[], [], []]
  for (const moment of Map.groupBy(line, ({ operatedOn, recordedAt }) => operatedOn + recordedAt).values()) {
    const [bought, sold] = ['buy', 'sell'].map((kind) => moment.filter(({ type }) => type === kind))
    const held = quantityOf(trades)
    const short = moment.some(
      ({ type }, n) => type === 'sell' && held + quantityOf(moment.slice(0, n + 1)) < 0n,
    )
    const turns = short && held + quantityOf(moment) >= 0n
    if (bought.length && sold.length) (turns ? turned : together).push(moment[0].operatedOn)
    trades.push(...(turns ? [...bought, ...sold] : moment))
  }
  return { trades, turned, together }
}
