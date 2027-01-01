import { commitmentOf } from '@abacus/commitments'
import { type CalendarDate, compareQuantities, quantity, quantityText } from '@abacus/kernel'
import { type Instrument, instruments, priceHistory, quotesOf } from '@abacus/market'
import { type Executor, Refusal } from '@abacus/platform'
import { NONE } from './cents.ts'
import { holdingsOf } from './cost.ts'
import { natureOf } from './masses.ts'
import { type Asset, assetsOf, holdAssets, tradesOf } from './rows.ts'
import { ASSET_NATURES, type AssetNature } from './vocabulary.ts'

/**
 * What a person holds, or follows: an asset with no operation is simply one being
 * watched, and buying some later makes it a holding with nothing to declare again.
 *
 * A person names an asset once, whatever the case, and holds an instrument once. The
 * instrument is shared with everyone who holds it: the gesture records it in the
 * market before it declares the asset, and nothing here changes or removes it.
 */

/** What is said of an asset to declare it. */
export interface AssetSaid {
  name: string
  /** What quotes it, as the market recorded it. Left out for what no source quotes, which is priced by hand. */
  instrument?: Instrument
  /** Only for what no source quotes, where nothing else can say it. */
  nature?: AssetNature
}

/**
 * Declares an asset. One whose instrument the person already holds is given back as
 * it is, whatever the name said: one instrument is one holding, which two names would
 * split in half. An asset can thus be declared along with its operation, and again.
 *
 * Refuses with `nature_comes_from_source` a nature said of a quoted asset, which
 * would read as a fact when its source is the one to say it, with `invalid_input` a
 * name made of blanks and a nature that does not exist, and with `asset_exists` a name
 * already given.
 */
export async function declareAsset(tx: Executor, userId: string, said: AssetSaid): Promise<Asset> {
  const { name, instrument, nature } = said
  if (instrument && nature)
    throw new Refusal(
      'nature_comes_from_source',
      'A quoted asset is typed by its price source: leave the nature out, or drop the source',
    )
  requireName(name)
  if (nature && !ASSET_NATURES.includes(nature)) throw new Refusal('invalid_input', 'Unknown nature')
  // Waits for a declaration of the same name or the same instrument that is not done
  // yet. What it left is read after, in a query of its own, which alone can see it.
  const [declared] = await tx<Asset[]>`
    insert into investments.asset (user_id, name, instrument_id, nature)
    values (${userId}, ${name}, ${instrument?.id ?? null}, ${instrument ? null : (nature ?? 'other')})
    on conflict do nothing
    returning id, name, instrument_id, nature, manual_price, manual_priced_on
  `
  if (declared) return declared
  const [held] = instrument
    ? await tx<Asset[]>`
        select id, name, instrument_id, nature, manual_price, manual_priced_on
        from investments.asset
        where user_id = ${userId} and instrument_id = ${instrument.id}
      `
    : []
  if (!held) throw nameTaken(name)
  return held
}

function requireName(name: string): void {
  if (name.trim() === '') throw new Refusal('invalid_input', 'An asset has a name')
}

const nameTaken = (name: string) =>
  new Refusal('asset_exists', `An asset of this user is already named "${name}"`)

/**
 * Refuses with `asset_not_found`, with `invalid_input` a name made of blanks, and with
 * `asset_exists` the name of another asset.
 */
export async function renameAsset(tx: Executor, userId: string, id: string, name: string): Promise<Asset> {
  requireName(name)
  try {
    const [renamed] = await tx<Asset[]>`
      update investments.asset set name = ${name}, updated_at = now()
      where user_id = ${userId} and id = ${id}
      returning id, name, instrument_id, nature, manual_price, manual_priced_on
    `
    if (renamed) return renamed
  } catch (e) {
    throw (e as { code?: string }).code === '23505' ? nameTaken(name) : e
  }
  throw new Refusal('asset_not_found', `No asset ${id} for this user`)
}

const PLAIN_DECIMAL = /^-?\d+(\.\d+)?$/
/** The first price too high for its column, which keeps ten digits before the point. */
const TOO_HIGH = quantity('10000000000')

/**
 * The price of one unit as its column keeps it, with eight decimals like a quantity. It
 * is judged too high once rounded. Zero is a price: that of what is worth nothing.
 */
function keptPrice(text: string): string {
  const price = PLAIN_DECIMAL.test(text) ? quantity(text) : null
  if (!price || compareQuantities(price, NONE) < 0)
    throw new Refusal('bad_amount', 'A price is a number, never below zero')
  const rounded = quantityText(price)
  if (compareQuantities(quantity(rounded), TOO_HIGH) >= 0)
    throw new Refusal('bad_amount', 'A price has ten digits at most before its decimals')
  return rounded
}

/**
 * Records what one unit was worth on a day, for what no source quotes, and gives the
 * asset with the price it then shows. It is kept among the past prices, where a second
 * one for the same day replaces the first. It is the one shown too, unless the one
 * shown until then is of a later day.
 *
 * Refuses with `bad_amount`, `asset_not_found` and `asset_is_quoted`.
 */
export async function setManualPrice(
  tx: Executor,
  userId: string,
  id: string,
  said: { price: string; on: CalendarDate },
): Promise<Asset> {
  const price = keptPrice(said.price)
  const [asset] = (await holdAssets(tx, userId, [id])) as [Asset]
  if (asset.instrumentId)
    throw new Refusal(
      'asset_is_quoted',
      `"${asset.name}" takes its price from its source: one typed by hand would be a second answer`,
    )
  await tx`
    insert into investments.asset_price (asset_id, quoted_on, price)
    values (${asset.id}, ${said.on}, ${price})
    on conflict (asset_id, quoted_on) do update set price = excluded.price
  `
  if (asset.manualPricedOn && said.on < asset.manualPricedOn) return asset
  const [priced] = await tx<[Asset]>`
    update investments.asset
    set manual_price = ${price}, manual_priced_on = ${said.on}, updated_at = now()
    where id = ${asset.id}
    returning id, name, instrument_id, nature, manual_price, manual_priced_on
  `
  return priced
}

/**
 * Forgets an asset nothing happened on, with the prices typed for it. Its instrument
 * stays: someone else may hold it.
 *
 * Refuses with `asset_not_found`; with `asset_has_operations` one that carries some,
 * any kind and any day: it is part of the history, and its cost would go with it; and
 * with `asset_has_plans` one that a placement buys, or bought before it was stopped.
 *
 * The asset is held first, so that nothing names it between the count and the end.
 */
export async function stopFollowing(tx: Executor, userId: string, id: string): Promise<void> {
  const [asset] = (await holdAssets(tx, userId, [id], 'drop')) as [Asset]
  const [{ operations, plans }] = await tx<[{ operations: number; plans: number }]>`
    select (select count(*)::int from investments.investment_operation
            where user_id = ${userId} and asset_id = ${asset.id}) as operations,
           (select count(*)::int from investments.plan where asset_id = ${asset.id}) as plans
  `
  if (operations > 0)
    throw new Refusal('asset_has_operations', `"${asset.name}" carries operations: ${operations}`)
  if (plans > 0)
    throw new Refusal('asset_has_plans', `"${asset.name}" is what scheduled placements buy: ${plans}`)
  await tx`delete from investments.asset where id = ${asset.id}`
}

/** A commitment is a placement or is none, whatever the day it is read on. */
const ANY_DAY = '9999-12-31' as CalendarDate

/**
 * Says what a scheduled placement buys, in the place of what it bought until then:
 * it buys one asset, and always one. To call with the commitment held.
 *
 * Refuses with `commitment_not_found`, with `not_a_placement` a commitment that buys
 * nothing, and with `asset_not_found`.
 */
export async function attachPlan(
  tx: Executor,
  userId: string,
  commitmentId: string,
  assetId: string,
): Promise<void> {
  const commitment = await commitmentOf(tx, userId, commitmentId, ANY_DAY)
  if (commitment.kind !== 'investment_plan')
    throw new Refusal('not_a_placement', 'Only a scheduled placement buys an asset')
  const [asset] = (await holdAssets(tx, userId, [assetId])) as [Asset]
  await tx`
    insert into investments.plan (commitment_id, asset_id) values (${commitment.id}, ${asset.id})
    on conflict (commitment_id) do update set asset_id = excluded.asset_id
  `
}

/** An asset with all that a list shows of it. */
export interface ListedAsset extends Asset {
  instrument: Instrument | null
  /** The nature its source gives it, or the one the person said: an asset always has one. */
  mass: AssetNature
  /** The last one its source gave, or the last one typed by hand. Null when there is none. */
  price: string | null
  /** Whether some account has some of it left on that day; false for one that is only followed. */
  held: boolean
}

/** Everything a person holds or follows on a day, by name. */
export async function listAssets(sql: Executor, userId: string, on: CalendarDate): Promise<ListedAsset[]> {
  const assets = await assetsOf(sql, userId)
  const quoted = assets.flatMap(({ instrumentId }) => instrumentId ?? [])
  const known = new Map((await instruments(sql, quoted)).map((instrument) => [instrument.id, instrument]))
  const quotes = await quotesOf(sql, quoted)
  const held = new Set(holdingsOf(await tradesOf(sql, userId), new Map(), on).map(({ assetId }) => assetId))
  return assets.map((asset) => {
    const { id, instrumentId, nature, manualPrice } = asset
    const instrument = (instrumentId && known.get(instrumentId)) || null
    return {
      ...asset,
      instrument,
      mass: natureOf(instrument?.kind ?? null, nature),
      price: (instrumentId && quotes.get(instrumentId)?.price) ?? manualPrice,
      held: held.has(id),
    }
  })
}

/**
 * The prices of an asset, oldest first: those its source gave, or those typed by hand.
 * All of them, the days between two dates, both included, or the last days that end on
 * its latest known price. Refuses with `asset_not_found`.
 */
export async function assetPrices(
  sql: Executor,
  userId: string,
  id: string,
  window?: { from: CalendarDate; to: CalendarDate } | { lastDays: number },
): Promise<{ day: CalendarDate; price: string }[]> {
  const [asset] = await assetsOf(sql, userId, [id])
  if (!asset) throw new Refusal('asset_not_found', `No asset ${id} for this user`)
  if (asset.instrumentId) return await priceHistory(sql, asset.instrumentId, window)
  const within =
    window === undefined
      ? sql``
      : 'lastDays' in window
        ? sql`and quoted_on > (
            select max(quoted_on) from investments.asset_price where asset_id = ${asset.id}
          ) - ${window.lastDays}::int`
        : sql`and quoted_on between ${window.from} and ${window.to}`
  return await sql<{ day: CalendarDate; price: string }[]>`
    select quoted_on as day, price from investments.asset_price
    where asset_id = ${asset.id} ${within}
    order by quoted_on
  `
}

/** The instruments a person holds or follows, in no order: those worth asking a price for. */
export async function followedInstruments(sql: Executor, userId: string): Promise<string[]> {
  return (await assetsOf(sql, userId)).flatMap(({ instrumentId }) => instrumentId ?? [])
}
