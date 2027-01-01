import type { CalendarDate } from '@abacus/kernel'
import { type Executor, Refusal } from '@abacus/platform'
import type { Trade } from './cost.ts'
import type { AssetNature, OperationType } from './vocabulary.ts'

/**
 * What the module keeps, as its readers get it: days as calendar days, amounts,
 * prices and quantities as texts, in euros. The instrument behind an asset and its
 * quotes are the market's, the cash an operation moved is the ledger's: they are
 * read there, and never copied here.
 *
 * The files of the module share all of this.
 */

/** What a person holds, or only follows: nothing says so but its operations. */
export interface Asset {
  id: string
  name: string
  /** Null for what no source quotes: it is priced by hand. */
  instrumentId: string | null
  /** Said by the person when no source can, null otherwise. */
  nature: AssetNature | null
  /** The last price typed by hand, and its day: both or neither, and none on a quoted asset. */
  manualPrice: string | null
  manualPricedOn: CalendarDate | null
}

/** What happened inside an investment account. */
export interface Operation {
  id: string
  accountId: string
  /** Null on a fee of the account, which is about no asset. */
  assetId: string | null
  type: OperationType
  /** On a purchase or a sale only. */
  quantity: string | null
  /** What left or entered the account, always above zero: the type says which way. */
  amount: string
  currency: string
  operatedOn: CalendarDate
  note: string | null
  /** The transfer that paid for it, when a scheduled placement recorded both. */
  movementId: string | null
}

/** The assets of a person, by name, or these alone; one that is missing or someone else's is left out. */
export async function assetsOf(sql: Executor, userId: string, ids?: readonly string[]): Promise<Asset[]> {
  return await sql<Asset[]>`
    select id, name, instrument_id, nature, manual_price, manual_priced_on
    from investments.asset
    where user_id = ${userId} ${ids ? sql`and id = any(${[...ids]}::uuid[])` : sql``}
    order by name
  `
}

/**
 * Holds these assets until the transaction ends, and gives them as they then
 * stand, each once, by ascending id. What is held of an asset is read after this,
 * in a query of its own: in the same one, Postgres would give the operations as
 * they were before the wait.
 *
 * To `use` one keeps the quantity held as it is read, from any other gesture that
 * writes its operations. To `drop` one also keeps anyone from naming it: an
 * operation or a placement that does waits, then finds no asset.
 *
 * Refuses with `asset_not_found`, which names the first one missing, in the same
 * words for someone else's.
 */
export async function holdAssets(
  tx: Executor,
  userId: string,
  ids: readonly string[],
  how: 'use' | 'drop' = 'use',
): Promise<Asset[]> {
  const held = await tx<Asset[]>`
    select id, name, instrument_id, nature, manual_price, manual_priced_on
    from investments.asset
    where user_id = ${userId} and id = any(${[...ids]}::uuid[])
    order by id ${how === 'drop' ? tx`for update` : tx`for no key update`}
  `
  const found = new Set(held.map(({ id }) => id))
  // An id may be written in capitals: the base gives it back in lower case.
  const missing = ids.find((id) => !found.has(id.toLowerCase()))
  if (missing !== undefined) throw new Refusal('asset_not_found', `No asset ${missing} for this user`)
  return held
}

/**
 * Every purchase and sale of a person, those to come included, or those of these
 * assets alone. In no order: `inOrder` gives them the one every figure follows.
 */
export async function tradesOf(
  sql: Executor,
  userId: string,
  among?: { assetIds: readonly string[] },
): Promise<Trade[]> {
  return await sql<Trade[]>`
    select id, account_id, asset_id, type, quantity, amount, operated_on,
           -- As a text: a Date would lose the microseconds, which tell apart two
           -- operations of one batch.
           to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as recorded_at
    from investments.investment_operation
    where user_id = ${userId} and type in ('buy', 'sell')
      ${among ? sql`and asset_id = any(${[...among.assetIds]}::uuid[])` : sql``}
  `
}

/**
 * The asset each scheduled placement buys, by commitment, stopped ones included,
 * or those of these commitments alone. One that is missing, someone else's or
 * that buys nothing is left out.
 */
export async function plansOf(
  sql: Executor,
  userId: string,
  commitmentIds?: readonly string[],
): Promise<Map<string, string>> {
  const plans = await sql<{ commitmentId: string; assetId: string }[]>`
    select p.commitment_id, p.asset_id
    from investments.plan p
    join investments.asset a on a.id = p.asset_id
    where a.user_id = ${userId}
      ${commitmentIds ? sql`and p.commitment_id = any(${[...commitmentIds]}::uuid[])` : sql``}
  `
  return new Map(plans.map(({ commitmentId, assetId }) => [commitmentId, assetId]))
}

/**
 * Brings what placements buy to what an image that knows only the column of the
 * commitment recorded there: an asset missing here, or another one. An asset is never
 * taken away from a placement, so a link this does not name is left as it is.
 *
 * Whose they are is not checked: the links come from the column, which was checked
 * when it was written. To call with the commitments held, so that nobody changes
 * them meanwhile. Nothing is written when nothing differs.
 *
 * It goes away with that column, in the last step of issue #192.
 */
export async function alignPlans(
  tx: Executor,
  links: readonly { commitmentId: string; assetId: string }[],
): Promise<{ created: number; corrected: number }> {
  const commitmentIds = links.map(({ commitmentId }) => commitmentId)
  const aligned = await tx<{ created: boolean }[]>`
    with known as (
      select commitment_id from investments.plan where commitment_id = any(${commitmentIds}::uuid[])
    ), said as (
      select * from unnest(${commitmentIds}::uuid[], ${links.map(({ assetId }) => assetId)}::uuid[])
                      as l (commitment_id, asset_id)
    )
    insert into investments.plan as p (commitment_id, asset_id)
    select commitment_id, asset_id from said order by commitment_id
    on conflict (commitment_id) do update set asset_id = excluded.asset_id
      where p.asset_id <> excluded.asset_id
    returning commitment_id not in (select commitment_id from known) as created
  `
  const created = aligned.filter((link) => link.created).length
  return { created, corrected: aligned.length - created }
}
