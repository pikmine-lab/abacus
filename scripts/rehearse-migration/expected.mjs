// What the new version should read of the investments, worked out from what the
// version before read and from the rows, for the comparison to be strict: what
// the new one reads is either this, or a gap.
//
// The two count a few things otherwise, on purpose. Each is worked out here,
// named by its rows, and carried up to the totals, the masses, the orders and the
// days that follow from it.
//
// - A trade or a transfer dated ahead counts on its day, and not before.
// - Of a purchase and a sale recorded at the same moment, the purchase comes
//   first when the sale has nothing to sell without it: nothing but a random
//   identifier ordered them.
// - An asset on several accounts is the sum of its lines, each rounded apart and
//   at the cost of its own account. What one account sold ahead of its purchase is
//   no longer taken from what another one holds.
// - A transfer from an account to itself puts nothing in, and a purchase on a
//   deferred card takes nothing out before its debit.
// - A cost that falls halfway between two cents goes up.
// - A malformed ISIN is not given any more.
//
// A figure is only replaced where the former count, played again here, gives what
// the version before read. Anywhere else what it read is kept, so that whatever
// moves there is a gap.

import { isDeepStrictEqual } from 'node:util'
import { expectedDays } from './expected-days.mjs'
import { coveredFirst, figuresSaid, inTurn, leftBy, quantityOf, reads } from './expected-lines.mjs'
import { euros, integer, rounded, sum, written } from './figures.mjs'
import { lineName, massesOf } from './investments.mjs'

const NAMES = new Intl.Collator('fr', { sensitivity: 'base', numeric: true })
const cents = (amount) => integer(amount ?? '0.00')

/** What is worth the most first, what has no price last. Two worth the same keep their order. */
const byValue = (rows) =>
  rows.toSorted((a, b) => {
    if (a.value === null || b.value === null) return Number(a.value === null) - Number(b.value === null)
    return Number(cents(b.value) - cents(a.value))
  })

/** What lines add up to. Those without a price are left out of the value, and then no gain is said. */
function totalsOf(lines) {
  const unpriced = lines.filter(({ value }) => value === null).length
  const total = (name) => euros(sum(lines.map((line) => cents(line[name]))))
  return {
    value: total('value'),
    costBasis: total('costBasis'),
    gain: unpriced ? null : total('gain'),
    unpriced,
  }
}

const massesIn = (lines) =>
  byValue(
    [...Map.groupBy(lines, ({ mass }) => mass)].map(([nature, positions]) => ({
      ...{ nature, positions },
      ...totalsOf(positions),
    })),
  )

/** This account with these lines, in their order, and that much put in. */
function accountWith(account, lines, contributions) {
  const { value: holdings, costBasis, unpriced } = totalsOf(lines)
  const value = cents(account.cash) + cents(holdings)
  return {
    ...account,
    value: euros(value),
    costBasis,
    contributions,
    performance: unpriced ? null : euros(value - cents(contributions)),
    unpriced,
    masses: massesOf(massesIn(lines)),
  }
}

/** How these lines split, all the accounts at once. */
function splitOf(lines) {
  const masses = massesIn(byValue(lines.toSorted((a, b) => NAMES.compare(a.name, b.name))))
  return { masses: massesOf(masses), order: masses.flatMap(({ positions }) => positions.map(lineName)) }
}

/** An asset from the lines that hold it. */
function wholeOf(lines) {
  if (!lines.length) return
  const quantities = lines.map(({ quantity }) => integer(quantity))
  const cost = sum(lines.map(({ averageCost }, n) => integer(averageCost) * quantities[n]))
  const total = (name) => lines[0][name] && euros(sum(lines.map((line) => cents(line[name]))))
  const { accountId: _, ...asset } = lines[0]
  return {
    ...asset,
    quantity: written(sum(quantities), 8),
    averageCost: written(rounded(cost, sum(quantities)).figure, 8),
    costBasis: total('costBasis'),
    value: total('value'),
    gain: total('gain'),
  }
}

/** The instrument with its ISIN in capitals, or without one that has not the form or the check digit. */
function withItsIsin(instrument) {
  if (!instrument) return instrument
  const [source, reference, name, said] = JSON.parse(instrument)
  const isin = said?.trim().toUpperCase() ?? ''
  // Each letter is two digits, then one digit in two is doubled from the right.
  const digits = [...isin].flatMap((sign) => [...`${Number.parseInt(sign, 36)}`]).reverse()
  const doubled = digits.flatMap((digit, n) => (n % 2 ? [...`${2 * digit}`] : [digit]))
  const good =
    /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(isin) &&
    doubled.reduce((total, digit) => total + Number(digit), 0) % 10 === 0
  return JSON.stringify([source, reference, name, good ? isin : null])
}

/**
 * The movements that put something in, or took it out, for the version before
 * and not for the new one: `put` is what each changes, in cents, by account.
 */
const notPutIn = ({ accounts }, movements, today) =>
  movements.flatMap(({ id, source, target, amount, day, waiting }) => {
    const rule =
      source === target ? 'toItself' : waiting ? 'undebited' : day > today ? 'transferToCome' : undefined
    // A transfer to itself was counted once, as money coming in.
    const counted = [[target, cents(amount)], ...(rule === 'toItself' ? [] : [[source, -cents(amount)]])]
    const put = counted.flatMap(([accountId, moved]) =>
      accounts.some((account) => account.id === accountId) ? [{ accountId, cents: -moved }] : [],
    )
    return rule && put.length ? [{ id, rule, day, put }] : []
  })

/** What was bought and sold, in turn, and each asset with its rank by name. */
function readingOf({ today, held }, { recordedAt, pricedAt }) {
  const trades = held.operations
    .filter(({ type }) => type === 'buy' || type === 'sell')
    .map(({ quantity, amount, ...trade }) => ({
      ...trade,
      ...{ quantity: integer(quantity), amount: integer(amount), recordedAt: recordedAt[trade.id] },
    }))
    .sort(inTurn)
  const assets = new Map(
    held.assets.map((asset, rank) => [
      asset.id,
      { ...asset, rank, pricedAt: pricedAt[asset.id] ?? null, unit: asset.price && integer(asset.price) },
    ]),
  )
  return { held, trades, assets, isCome: ({ operatedOn }) => operatedOn <= today }
}

/** A line as it should be, and the rules it follows. What nothing here explains stays as it was read. */
function expectedLine(name, all, { held, assets, isCome }) {
  const [{ accountId, assetId }] = all
  const { unit, ...asset } = assets.get(assetId)
  const said = held.lines.find((line) => lineName(line) === name)
  const { trades, turned, together } = coveredFirst(all.filter(isCome))
  const told = together.map((day) => ['together', `${name}, le ${day}`])
  if (!reads(said, leftBy(all, unit))) return { line: said, told }

  const figures = leftBy(trades, unit)
  const line = figures
    ? {
        ...{ accountId, assetId, name: asset.name, price: asset.price, pricedAt: asset.pricedAt },
        ...{ byHand: asset.manualPrice !== null, mass: asset.nature },
        ...said,
        ...figuresSaid(figures),
      }
    : undefined
  if (isDeepStrictEqual(line, said)) return { line, told }
  const ahead = all.filter((trade) => !isCome(trade)).map(({ id }) => ['toCome', `opération ${id}`])
  const inTurnAgain = turned.map((day) => ['turned', `${name}, le ${day}`])
  const why = [...ahead, ...inTurnAgain]
  return { line, told: [...told, ...(why.length ? why : [['halfway', name]])] }
}

/** Whether a row says exactly these figures. */
const says = (row, figures) =>
  row && figures
    ? Object.entries(figuresSaid(figures)).every(([name, figure]) => row[name] === figure)
    : !row && !figures

/** An asset over its accounts, from the lines they should have, and the rules it follows. */
function expectedWhole(asset, lines, { held, trades, isCome }, { costing, uncovered }) {
  const said = held.wholes.find(({ assetId }) => assetId === asset.id)
  const all = trades.filter(({ assetId }) => assetId === asset.id)
  if (!reads(said, leftBy(all, asset.unit))) return { whole: said, said, told: {} }
  const whole = wholeOf(lines.filter(({ assetId }) => assetId === asset.id))
  if (isDeepStrictEqual(whole, said)) return { whole, said, told: {} }

  // What is still to come is told by its operations: only what the accounts change is told here.
  const come = all.filter(isCome)
  const accounts = Map.groupBy(come, ({ accountId }) => accountId)
  const merged = leftBy(come, asset.unit)
  const moved = cents(whole?.value) - cents(said?.value)
  const short = [...accounts]
    .filter(([, line]) => quantityOf(line) < 0n)
    .map(([accountId]) => lineName({ accountId, assetId: asset.id }))
  const rows = short.length
    ? short.filter((line) => !uncovered.includes(line)).map((line) => ['borrowed', costing(line, moved)])
    : [['shared', costing(`actif ${asset.id}`, moved)]]
  const byAccounts = cents(whole?.value) !== (merged?.value?.figure ?? 0n)
  return {
    whole,
    said,
    told: {
      wholes: accounts.size > 1 && !says(whole, merged) ? [['sharedCost', `actif ${asset.id}`]] : [],
      accounts: byAccounts && moved !== 0n ? rows : [],
    },
  }
}

/** Sold with no purchase that ever covers it, of an asset that is on another account too. */
const uncoveredIn = (lines, trades) =>
  [...lines].flatMap(([name, line]) => {
    const [{ accountId, assetId }] = line
    const elsewhere = trades.some((trade) => trade.assetId === assetId && trade.accountId !== accountId)
    return elsewhere && quantityOf(line) < 0n ? [name] : []
  })

/**
 * What the new version should read of what this person holds, and `told`, by
 * check: each rule a difference follows, with the rows it is about. `uncovered`
 * names the lines that nothing lets through.
 *
 * `amounts` also says how many euros the whole moves by for an asset on several
 * accounts. That is an amount of theirs: to ask for, and not to publish.
 */
export function expectedOf(person, facts, { amounts = false } = {}) {
  const reading = readingOf(person, facts)
  const { held, trades, assets } = reading
  const costing = (what, moved) => (amounts ? `${what} : ${moved > 0n ? '+' : ''}${euros(moved)} €` : what)

  const traded = Map.groupBy(trades, lineName)
  const uncovered = uncoveredIn(traded, trades)
  const found = [...traded].map(([name, line]) => expectedLine(name, line, reading))
  const rankOf = ({ assetId }) => assets.get(assetId).rank
  const ranked = (rows) => byValue(rows.toSorted((a, b) => rankOf(a) - rankOf(b)))
  const on = (rows, { id }) => ranked(rows.filter(({ accountId }) => accountId === id))
  const kept = held.lines.filter((line) => !traded.has(lineName(line)))
  const all = [...kept, ...found.flatMap(({ line }) => line ?? [])]
  const lines = held.accounts.flatMap((account) => on(all, account))

  const wholes = [...assets.values()].map((asset) =>
    expectedWhole(asset, lines, reading, { costing, uncovered }),
  )
  const more = (figure) => wholes.map(({ whole, said }) => figure(whole) - figure(said))
  const unpriced = more((whole) => Number(whole?.value === null)).reduce((total, one) => total + one, 0)
  const value = cents(held.portfolio.value) + sum(more((whole) => cents(whole?.value)))

  const notPut = notPutIn(held, facts.movements, person.today)
  const accounts = held.accounts.map((account) => {
    // Its totals follow from its lines, or are left as they were read.
    if (!isDeepStrictEqual(accountWith(account, on(held.lines, account), account.contributions), account))
      return account
    const moved = notPut.flatMap(({ put }) => put.filter(({ accountId }) => accountId === account.id))
    const contributions = cents(account.contributions) + sum(moved.map((each) => each.cents))
    return accountWith(account, on(lines, account), euros(contributions))
  })
  const { masses, order } = held.portfolio
  const split = isDeepStrictEqual(splitOf(held.lines), { masses, order }) ? splitOf(lines) : { masses, order }

  // A transfer to come already counted on its day, in what is said of each.
  const daily = notPut
    .filter(({ rule }) => rule !== 'transferToCome')
    .map(({ put, ...movement }) => ({ ...movement, cents: sum(put.map((each) => each.cents)) }))
  const days = expectedDays(held, trades, daily, { costing, uncovered })
  const instruments = held.assets.map(({ instrument }) => withItsIsin(instrument))

  return {
    uncovered,
    told: {
      assets: held.assets.flatMap(({ id, instrument }, n) =>
        instrument === instruments[n] ? [] : [['isin', `actif ${id}`]],
      ),
      lines: found.flatMap(({ told }) => told),
      wholes: wholes.flatMap(({ told }) => told.wholes ?? []),
      accounts: [
        ...wholes.flatMap(({ told }) => told.accounts ?? []),
        ...notPut.map(({ id, rule }) => [rule, `movement ${id}`]),
      ],
      days: days.told,
    },
    held: {
      ...held,
      accounts,
      portfolio: { value: euros(value), unpriced: held.portfolio.unpriced + unpriced, ...split },
      assets: held.assets.map((asset, n) => ({
        ...asset,
        instrument: instruments[n],
        held: lines.some(({ assetId }) => assetId === asset.id),
      })),
      lines,
      wholes: ranked(wholes.flatMap(({ whole }) => whole ?? [])),
      days: days.days,
    },
  }
}
