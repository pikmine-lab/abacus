import * as investments from '@abacus/investments'
import { refreshQuotes } from '@abacus/market'
import * as z from 'zod'
import { amountOutput, dayOutput } from '../account-output.ts'
import { defineEntry } from '../entry.ts'
import { ASSET_NATURES, POSITION_SORTS, type PositionSortField } from '../vocabulary.ts'

const SORT_FIELDS = Object.keys(POSITION_SORTS) as PositionSortField[]

/** What is held of an asset, at its last known price. */
const holding = z.object({
  assetId: z.string(),
  assetName: z.string(),
  nature: z.enum(ASSET_NATURES),
  /** With eight decimals. */
  quantity: z.string(),
  /** Of one unit, order fees included, with eight decimals. */
  averageCost: amountOutput,
  costBasis: amountOutput,
  /** Of one unit, with eight decimals. Null when none is known, as the value and the gain then are. */
  price: amountOutput.nullable(),
  /** When the market made that price, or the day it was typed for, at midnight UTC. */
  pricedAt: z.date().nullable(),
  /** Typed by hand: its day is worth showing, and not its hour. */
  manualPrice: z.boolean(),
  value: amountOutput.nullable(),
  /** The value less the cost. Dividends and fees are not in it: they went through the cash. */
  gain: amountOutput.nullable(),
})
export type HeldAssetRead = z.output<typeof holding>

/** The same on one account, with the cost of what was bought there. */
const position = holding.extend({ accountId: z.string() })
export type PositionRead = z.output<typeof position>

/** The holdings of one nature, with their totals. */
const mass = z.object({
  nature: z.enum(ASSET_NATURES),
  /** In the order asked for. */
  positions: z.array(position),
  /** Of the positions that have a price. */
  value: amountOutput,
  costBasis: amountOutput,
  /** Null while a position has no price. */
  gain: amountOutput.nullable(),
  /** How many positions have no price. */
  unpriced: z.int(),
})
export type MassRead = z.output<typeof mass>

const totals = z.object({
  /** The cash, and the positions that have a price. */
  value: amountOutput,
  cash: amountOutput,
  /** The positions that have a price: what the value of a mass is a share of. */
  holdings: amountOutput,
  costBasis: amountOutput,
  /** The holdings less their cost. Null while a position has no price. */
  gain: amountOutput.nullable(),
  /** What was put in, less what was taken out. */
  netContributions: amountOutput,
  /** The value less what was put in: dividends and fees are in it. Null while a position has no price. */
  totalReturn: amountOutput.nullable(),
  /** How many positions have no price. */
  unpriced: z.int(),
  /** How many positions there are, each account's counted on its own. */
  positionCount: z.int(),
})

const euros = (amount: string) => ({ amount, currency: 'EUR' })
const eurosOrNull = (amount: string | null) => (amount === null ? null : euros(amount))

const holdingFrom = <P extends investments.HeldAsset>(held: P) => ({
  ...held,
  averageCost: euros(held.averageCost),
  costBasis: euros(held.costBasis),
  price: eurosOrNull(held.price),
  value: eurosOrNull(held.value),
  gain: eurosOrNull(held.gain),
})

const massFrom = ({
  positions,
  value,
  costBasis,
  gain,
  ...rest
}: investments.Mass<investments.Position>) => ({
  ...rest,
  positions: positions.map(holdingFrom),
  value: euros(value),
  costBasis: euros(costBasis),
  gain: eurosOrNull(gain),
})

const totalsFrom = (said: investments.Totals, positionCount: number) => ({
  value: euros(said.value),
  cash: euros(said.cash),
  holdings: euros(said.holdings),
  costBasis: euros(said.costBasis),
  gain: eurosOrNull(said.gain),
  netContributions: euros(said.netContributions),
  totalReturn: eurosOrNull(said.totalReturn),
  unpriced: said.unpriced,
  positionCount,
})

/**
 * What a person holds today, account by account and altogether, at the last known
 * prices, in euros.
 *
 * - `accounts` has every investment account, closed ones included, by name.
 * - `masses` has the positions of every account by nature, the mass worth the most
 *   first. An asset on two accounts is two positions, each with its own cost.
 * - `assets` has each asset once, its accounts added up. One that is only followed is
 *   in `assets` of the entry of that name, and not here.
 * - `since` is the day of the first operation, whatever it was and even to come: where
 *   a history can start. Null before there is one.
 * - `sort` orders the positions and the assets: what is worth the most first, unless
 *   told otherwise.
 *
 * The prices are brought up to date first, which may ask a source over the network.
 * When it does not answer, the last ones stored stand.
 */
export const portfolio = defineEntry({
  name: 'portfolio',
  kind: 'query',
  access: 'owner',
  input: z.object({
    sort: z.object({ field: z.enum(SORT_FIELDS), direction: z.enum(['asc', 'desc']) }).optional(),
  }),
  output: z.object({
    accounts: z.array(
      totals.extend({
        accountId: z.string(),
        name: z.string(),
        positions: z.array(position),
        masses: z.array(mass),
      }),
    ),
    masses: z.array(mass),
    totals,
    assets: z.array(holding),
    since: dayOutput.nullable(),
  }),
  async run({ sql, context: { userId, today } }, { sort }) {
    await refreshQuotes(sql, await investments.followedInstruments(sql, userId))
    const held = await investments.portfolio(sql, userId, today, sort)
    return {
      accounts: held.accounts.map(({ accountId, name, positions, masses, ...said }) => ({
        accountId,
        name,
        ...totalsFrom(said, positions.length),
        positions: positions.map(holdingFrom),
        masses: masses.map(massFrom),
      })),
      masses: held.masses.map(massFrom),
      totals: totalsFrom(
        held.totals,
        held.accounts.reduce((count, { positions }) => count + positions.length, 0),
      ),
      assets: held.assets.map(holdingFrom),
      since: held.since,
    }
  },
})
