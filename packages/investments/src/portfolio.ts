import {
  add,
  addDays,
  addQuantities,
  amountOf,
  type CalendarDate,
  daysBetween,
  type Money,
  perUnit,
  quantity,
  quantityText,
  subtract,
  times,
} from '@abacus/kernel'
import { contributionSeries, contributionsOn, listAccounts } from '@abacus/ledger'
import { closesOf, instruments, quotesOf } from '@abacus/market'
import type { Executor } from '@abacus/platform'
import { sortBy } from '@abacus/platform/sort'
import { NOTHING, read } from './cents.ts'
import { type Holding, holdingsOf, type Trade } from './cost.ts'
import { type Mass, massesOf, natureOf } from './masses.ts'
import { type Asset, assetsOf, tradesOf } from './rows.ts'
import { type Closes, historyOf, type ValuationDay, type ValuationHistory, worthByDay } from './series.ts'
import { type AssetNature, DEFAULT_POSITION_SORT, type PositionSort } from './vocabulary.ts'

/**
 * What a person holds is worth, on a day or day by day. These only read: whoever calls
 * them brings the prices up to date before, and gives the day.
 *
 * The investment accounts are all counted, closed ones included: one of them may still
 * hold something. What has no price is never given one by guesswork. It is left out of a
 * value, and a gain or a return that would be short of it is not said.
 */

/** A line: an asset on an account, with its last price. */
export interface Position extends Holding {
  assetName: string
  nature: AssetNature
  /** Of one unit. Null when none is known, as the value and the gain then are. */
  price: string | null
  /** When the market made that price, or the day it was typed for, at midnight UTC. */
  pricedAt: Date | null
  /** Typed by hand: its day is worth showing, and not its hour. */
  manualPrice: boolean
}

/** An asset over all the accounts that hold it: what its lines add up to, as they are shown. */
export type HeldAsset = Omit<Position, 'accountId'>

export interface Totals {
  /** The cash, and the lines that have a price. */
  value: string
  cash: string
  /** The lines that have a price. */
  holdings: string
  /** What the lines cost, order fees included. */
  costBasis: string
  /** The holdings less their cost. Null while a line has no price: its cost would show as a loss. */
  gain: string | null
  /** What had been put in by then, less what had been taken out. */
  netContributions: string
  /** The value less what was put in, so dividends and fees are in it. Null while a line has no price. */
  totalReturn: string | null
  /** How many lines have no price, which says how partial the value is. */
  unpriced: number
}

export interface PortfolioAccount extends Totals {
  accountId: string
  name: string
  positions: Position[]
  /** The same lines by nature. */
  masses: Mass<Position>[]
}

export interface Portfolio {
  /** Every investment account, by name. */
  accounts: PortfolioAccount[]
  /** The lines of every account by nature. An asset on two accounts is two lines, each with its own cost. */
  masses: Mass<Position>[]
  totals: Totals
  assets: HeldAsset[]
  /** The day of the first operation, whatever it was. Null before there is one. */
  since: CalendarDate | null
}

/** The most days a history goes through: a century. */
const MOST_DAYS = 36_525

const total = (amounts: readonly (string | null)[]): Money =>
  amounts
    .filter((amount) => amount !== null)
    .map(read)
    .reduce(add, NOTHING)

const instrumentsOf = (assets: readonly Asset[]): string[] =>
  assets.flatMap(({ instrumentId }) => instrumentId ?? [])

/** The day of the first operation of a person, whatever it was. */
async function firstOperationOn(sql: Executor, userId: string): Promise<CalendarDate | null> {
  const [row] = await sql<[{ first: CalendarDate | null }]>`
    select min(operated_on) as first from investments.investment_operation where user_id = ${userId}
  `
  return row.first
}

/** The assets of a person by name, and the last price of each, or null when none is known. */
async function pricedAssets(
  sql: Executor,
  userId: string,
): Promise<{ assets: Asset[]; prices: Map<string, string>; pricedAt: Map<string, Date> }> {
  const assets = await assetsOf(sql, userId)
  const quotes = await quotesOf(sql, instrumentsOf(assets))
  const prices = new Map<string, string>()
  const pricedAt = new Map<string, Date>()
  for (const { id, instrumentId, manualPrice, manualPricedOn } of assets) {
    const quote = instrumentId === null ? undefined : quotes.get(instrumentId)
    const price = quote?.price ?? manualPrice
    const at = quote?.quotedAt ?? (manualPricedOn && new Date(manualPricedOn))
    if (price !== null) prices.set(id, price)
    if (at) pricedAt.set(id, at)
  }
  return { assets, prices, pricedAt }
}

/**
 * These lines in that order. The name settles a tie, and the order they come in what it
 * leaves: one portfolio read twice never shows two lines swapped.
 */
function ranked<P extends HeldAsset>(
  lines: readonly P[],
  { field, direction }: PositionSort,
  nameOf: (line: P) => string | number,
): P[] {
  const keyOf = (line: P) => {
    if (field === 'name') return nameOf(line)
    const figure = line[field]
    return figure === null ? null : Number(figure)
  }
  return sortBy(sortBy([...lines], nameOf, 'asc'), keyOf, direction)
}

function totalsOf(lines: readonly HeldAsset[], cash: Money, contributions: Money): Totals {
  const holdings = total(lines.map(({ value }) => value))
  const cost = total(lines.map(({ costBasis }) => costBasis))
  const value = add(cash, holdings)
  const unpriced = lines.filter((line) => line.value === null).length
  return {
    value: amountOf(value),
    cash: amountOf(cash),
    holdings: amountOf(holdings),
    costBasis: amountOf(cost),
    gain: unpriced === 0 ? amountOf(subtract(holdings, cost)) : null,
    netContributions: amountOf(contributions),
    totalReturn: unpriced === 0 ? amountOf(subtract(value, contributions)) : null,
    unpriced,
  }
}

/**
 * An asset from its lines. Each account keeps the cost of what it bought, so the average
 * is that of these costs: to walk the trades as if on one account would mix them.
 */
function wholeOf(lines: readonly Position[]): HeldAsset {
  const { accountId: _, ...asset } = lines[0]!
  const held = lines.map((line) => quantity(line.quantity))
  const whole = held.reduce(addQuantities)
  const cost = lines.map(({ averageCost }, n) => times(read(averageCost), held[n]!)).reduce(add)
  const sumOf = (figure: 'costBasis' | 'value' | 'gain') => amountOf(total(lines.map((line) => line[figure])))
  return {
    ...asset,
    quantity: quantityText(whole),
    averageCost: perUnit(cost, whole),
    costBasis: sumOf('costBasis'),
    // The price is that of the asset: all its lines have a value, or none has.
    value: asset.value && sumOf('value'),
    gain: asset.gain && sumOf('gain'),
  }
}

/**
 * What a person holds on that day, account by account and altogether, at the last known
 * prices. Seven queries at most, however many accounts and assets there are.
 *
 * `sort` orders the lines and the assets. The masses go by what they are worth, the
 * lines of each in that same order.
 */
export async function portfolio(
  sql: Executor,
  userId: string,
  on: CalendarDate,
  sort: PositionSort = DEFAULT_POSITION_SORT,
): Promise<Portfolio> {
  const held = (await listAccounts(sql, userId, on)).filter(({ behavior }) => behavior === 'investment')
  const contributions = await contributionsOn(
    sql,
    userId,
    on,
    held.map(({ id }) => id),
  )
  const since = await firstOperationOn(sql, userId)
  const trades = await tradesOf(sql, userId)
  const { assets, prices, pricedAt } = await pricedAssets(sql, userId)
  const kinds = new Map((await instruments(sql, instrumentsOf(assets))).map(({ id, kind }) => [id, kind]))

  const byId = new Map(
    assets.map(({ id, name, instrumentId, nature, manualPrice }) => [
      id,
      {
        assetName: name,
        nature: natureOf((instrumentId && kinds.get(instrumentId)) || null, nature),
        price: prices.get(id) ?? null,
        pricedAt: pricedAt.get(id) ?? null,
        manualPrice: manualPrice !== null,
      },
    ]),
  )
  const lines = holdingsOf(trades, prices, on).flatMap((holding): Position[] => {
    // Read after the trades: an asset that went away in between is held no more.
    const asset = byId.get(holding.assetId)
    return asset ? [{ ...holding, ...asset }] : []
  })
  // The names of one account go as the database orders them, as those of every list it gives.
  const ranks = new Map(assets.map(({ id }, rank) => [id, rank]))
  const rankOf = ({ assetId }: HeldAsset) => ranks.get(assetId)!

  const byAccount = Map.groupBy(lines, ({ accountId }) => accountId)
  const accounts = held.map(({ id, name, balance }) => {
    const positions = ranked(byAccount.get(id) ?? [], sort, rankOf)
    return {
      accountId: id,
      name,
      ...totalsOf(positions, read(balance), read(contributions.get(id) ?? '0')),
      positions,
      masses: massesOf(positions),
    }
  })
  const all = accounts.flatMap(({ positions }) => positions)
  const assetsHeld = [...Map.groupBy(all, ({ assetId }) => assetId).values()].map(wholeOf)
  return {
    accounts,
    masses: massesOf(ranked(all, sort, ({ assetName }) => assetName)),
    totals: totalsOf(
      all,
      total(accounts.map(({ cash }) => cash)),
      total(accounts.map(({ netContributions }) => netContributions)),
    ),
    assets: ranked(assetsHeld, sort, rankOf),
    since,
  }
}

/** The closes of each asset up to that day: those of the market, or the prices typed by hand. */
async function closesByAsset(sql: Executor, userId: string, to: CalendarDate): Promise<Map<string, Closes>> {
  const assets = await assetsOf(sql, userId)
  const quoted = await closesOf(sql, instrumentsOf(assets), to)
  const typed = await sql<(Closes & { assetId: string })[]>`
    select p.asset_id,
           array_agg(p.quoted_on order by p.quoted_on) as days,
           array_agg(p.price order by p.quoted_on) as prices
    from investments.asset_price p
    join investments.asset a on a.id = p.asset_id
    where a.user_id = ${userId}
    group by p.asset_id
  `
  const byHand = new Map(typed.map(({ assetId, days, prices }) => [assetId, { days, prices }]))
  return new Map(
    assets.flatMap(({ id, instrumentId, manualPrice, manualPricedOn }): [string, Closes][] => {
      const closes = (instrumentId && quoted.get(instrumentId)) || byHand.get(id)
      if (closes) return [[id, closes]]
      // Typed before its history was kept: the only one there is.
      return manualPrice && manualPricedOn ? [[id, { days: [manualPricedOn], prices: [manualPrice] }]] : []
    }),
  )
}

/**
 * These trades in the groups whose worth is rounded apart. An asset traded on several
 * accounts goes account by account, as its lines do in a portfolio, so that the last day
 * is worth what they add up to. All the others go in one group: rounded account by
 * account, they would drift from their sum by a cent here and there.
 */
function roundedApart(trades: readonly Trade[]): Trade[][] {
  const accounts = new Map<string, Set<string>>()
  for (const { assetId, accountId } of trades)
    accounts.set(assetId, (accounts.get(assetId) ?? new Set()).add(accountId))
  const groups = Map.groupBy(trades, ({ assetId, accountId }) =>
    accounts.get(assetId)!.size > 1 ? accountId : null,
  )
  return [...groups.values()]
}

/**
 * What everything held was worth on each day of the window, cash included, against what
 * had been put in, and what these days come to. The window starts no sooner than the
 * first operation. Null when that leaves no day, or when there is no operation: no
 * history, as opposed to a flat one.
 *
 * It goes through a century at most, the last one of the window: one may be asked until
 * the year 9999, or an operation be dated of the year 202 by mistake.
 */
export async function valuationHistory(
  sql: Executor,
  userId: string,
  window: { from?: CalendarDate; to: CalendarDate },
): Promise<{ history: ValuationHistory; days: ValuationDay[] } | null> {
  const first = await firstOperationOn(sql, userId)
  if (!first) return null
  const { to } = window
  const start = window.from && window.from > first ? window.from : first
  if (start > to) return null
  const from = daysBetween(start, to) < MOST_DAYS ? start : addDays(to, 1 - MOST_DAYS)

  const held = (await listAccounts(sql, userId, to)).filter(({ behavior }) => behavior === 'investment')
  const flows = await contributionSeries(
    sql,
    userId,
    { from, to },
    held.map(({ id }) => id),
  )
  const trades = (await tradesOf(sql, userId)).filter(({ operatedOn }) => operatedOn <= to)
  const closes = await closesByAsset(sql, userId, to)
  const worths = roundedApart(trades).map((group) => worthByDay(group, closes, { from, to }))
  const days = flows.map(({ day, balance, contributed }, n) => {
    const value = add(read(balance), total(worths.map((worth) => worth[n]!)))
    return {
      day,
      value: amountOf(value),
      contributions: contributed,
      performance: amountOf(subtract(value, read(contributed))),
    }
  })
  return { history: historyOf(days), days }
}

/**
 * What the holdings of every account are worth together on that day, their cash aside,
 * and how many assets this leaves out for want of a price.
 */
export async function holdingsValue(
  sql: Executor,
  userId: string,
  on: CalendarDate,
): Promise<{ value: string; unpriced: number }> {
  const trades = await tradesOf(sql, userId)
  const { prices } = await pricedAssets(sql, userId)
  const lines = holdingsOf(trades, prices, on)
  const unpriced = lines.filter(({ value }) => value === null).map(({ assetId }) => assetId)
  return { value: amountOf(total(lines.map(({ value }) => value))), unpriced: new Set(unpriced).size }
}
