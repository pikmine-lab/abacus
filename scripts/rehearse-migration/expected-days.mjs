// What a portfolio should be worth on each day, from what the version before
// read of it. Only what two rules move is worked out: an asset on several
// accounts is rounded account by account, and some movements put nothing in.

import { isDeepStrictEqual } from 'node:util'
import { quantityOf } from './expected-lines.mjs'
import { euros, integer, PARTS, rounded, sum } from './figures.mjs'
import { lineName, milestonesOf } from './investments.mjs'

const above = (quantity) => (quantity > 0n ? quantity : 0n)

/** The price of an asset on each of these days: the last one known, the first one before there is any. */
function pricesOn(days, { id, manualPrice }, prices) {
  const known = Object.keys(prices[id] ?? {}).sort()
  if (!known.length) return days.map(() => (manualPrice === null ? 0n : integer(manualPrice)))
  let last = 0
  return days.map((day) => {
    while (known[last + 1] <= day) last++
    return integer(prices[id][known[last]])
  })
}

/** What these trades leave at the end of each of these days. */
function quantitiesOn(days, trades) {
  let [held, next] = [0n, 0]
  return days.map((day) => {
    for (; trades[next]?.operatedOn <= day; next++) held += quantityOf([trades[next]])
    return held
  })
}

/** What an asset is on each day, over all its accounts and on each. */
function followed(days, asset, prices, trades) {
  const theirs = trades.filter(({ assetId, operatedOn }) => assetId === asset.id && operatedOn <= days.at(-1))
  return {
    id: asset.id,
    prices: pricesOn(days, asset, prices),
    whole: quantitiesOn(days, theirs),
    accounts: [...Map.groupBy(theirs, ({ accountId }) => accountId)].map(([accountId, line]) => ({
      accountId,
      quantities: quantitiesOn(days, line),
    })),
  }
}

/**
 * How much the holdings move on each day, in cents, and why. Each account that
 * has some of an asset on several of them is rounded apart, and one that sold
 * more than it had no longer takes it from the others: `borrowed` has the lines
 * that did, with each day and what it moved then.
 */
function sharedOn(days, { assets, prices }, trades) {
  const all = assets.map((asset) => followed(days, asset, prices, trades))
  const shared = all.filter(({ accounts }) => accounts.length > 1)
  const borrowed = new Map()
  if (!shared.length) return { moved: days.map(() => 0n), borrowed, shared: [] }
  const alone = all.filter(({ accounts }) => accounts.length === 1)
  const worth = (some, n) => sum(some.map((asset) => above(asset.whole[n]) * asset.prices[n]))
  const cents = (parts) => rounded(parts, PARTS).figure
  const moved = days.map((day, n) => {
    const byAccount = new Map()
    for (const asset of shared)
      for (const { accountId, quantities } of asset.accounts) {
        byAccount.set(accountId, (byAccount.get(accountId) ?? 0n) + above(quantities[n]) * asset.prices[n])
        const apart = sum(asset.accounts.map((each) => above(each.quantities[n])))
        const lent = cents((apart - above(asset.whole[n])) * asset.prices[n])
        if (quantities[n] >= 0n || lent === 0n) continue
        const line = lineName({ accountId, assetId: asset.id })
        borrowed.set(line, [...(borrowed.get(line) ?? []), { day, cents: lent }])
      }
    const before = cents(worth(alone, n) + worth(shared, n))
    return cents(worth(alone, n)) + sum([...byAccount.values()].map(cents)) - before
  })
  return { moved, borrowed, shared: shared.filter(({ prices }) => prices.some((price) => price > 0n)) }
}

/** The days picked out of a history, from what it says of each. */
function pickedFrom({ value, contributions }) {
  const days = Object.keys(value)
    .sort()
    .map((day) => {
      const performance = euros(integer(value[day]) - integer(contributions[day]))
      return { day, value: value[day], contributions: contributions[day], performance }
    })
  const best = (isBetter) =>
    days.reduce((kept, day) => (isBetter(integer(day.performance), integer(kept.performance)) ? day : kept))
  const step = days.length <= 45 ? 'day' : 'month'
  return milestonesOf({
    step,
    start: days[0],
    end: days.at(-1),
    high: best((a, b) => a > b),
    low: best((a, b) => a < b),
    milestones:
      step === 'day' ? days : days.filter(({ day }, n) => days[n + 1]?.day.slice(0, 7) !== day.slice(0, 7)),
  })
}

/** What a rule moved and when, with the most it did on one day. */
const over = (what, moves, costing) =>
  costing(
    `${what}, ${moves.length} jour${moves.length > 1 ? 's' : ''} à partir du ${moves[0].day}`,
    moves.map(({ cents }) => cents).reduce((a, b) => (b * b > a * a ? b : a)),
  )

/**
 * The days of a portfolio as the new version should read them, and `told`, the
 * rules they follow. `movements` put `cents` more than the version before read,
 * from their day on. `costing` adds to a row what it moves the whole by.
 */
export function expectedDays(held, trades, movements, { costing, uncovered }) {
  const beyond = held.operations.filter(({ operatedOn }) => operatedOn > held.until)
  const told = beyond.map(({ id }) => ['beyond', `opération ${id}`])
  const { value, cash, contributions, ...picked } = held.days
  const days = Object.keys(value ?? {}).sort()
  if (!days.length) return { days: held.days, told }

  const moving = movements.filter(({ day, cents }) => cents !== 0n && day <= days.at(-1))
  told.push(...moving.map(({ rule, id }) => [rule, `movement ${id}`]))
  const { moved, borrowed, shared } = sharedOn(days, held, trades)
  for (const [line, moves] of borrowed)
    if (!uncovered.includes(line)) told.push(['borrowed', over(line, moves, costing)])
  const lent = new Set([...borrowed.values()].flatMap((moves) => moves.map(({ day }) => day)))
  const off = days.flatMap((day, n) => (moved[n] === 0n || lent.has(day) ? [] : [{ day, cents: moved[n] }]))
  if (off.length) told.push(['shared', over(shared.map(({ id }) => `actif ${id}`).join(', '), off, costing)])

  const put = (day) => sum(moving.filter((movement) => movement.day <= day).map(({ cents }) => cents))
  const withMore = (figures, moreOn) =>
    Object.fromEntries(days.map((day, n) => [day, euros(integer(figures[day]) + moreOn(day, n))]))
  const expected = {
    value: withMore(value, (day, n) => put(day) + moved[n]),
    cash: withMore(cash, put),
    contributions: withMore(contributions, put),
  }
  const follows = isDeepStrictEqual(pickedFrom({ value, contributions }), picked)
  return { days: { ...expected, ...(follows ? pickedFrom(expected) : picked) }, told }
}
