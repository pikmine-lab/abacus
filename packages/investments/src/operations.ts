import { createHash } from 'node:crypto'
import {
  type CalendarDate,
  compareQuantities,
  parseCalendarDate,
  quantity,
  quantityText,
} from '@abacus/kernel'
import { type Account, type CashEntryInput, getMovements, holdAccounts } from '@abacus/ledger'
import { type Executor, Refusal } from '@abacus/platform'
import { NONE, read, toCents } from './cents.ts'
import { lowestOf, moved, type Trade, totalOf } from './cost.ts'
import { assetsOf, holdAssets, type Operation, tradesOf } from './rows.ts'
import type { OperationSort, OperationType } from './vocabulary.ts'

/**
 * What happens inside the investment accounts of a person: what they bought and sold,
 * the dividends they received, the fees they paid, and the money each one moves.
 *
 * - An amount is what really left or entered the account, order fees included, and is
 *   always above zero: the type says which way it went.
 * - Several operations said together are one declaration: a purchase and the fee that
 *   came with it are all kept, or none is.
 * - A correction never changes the type nor the asset: that would be another operation.
 *   The wrong one is deleted, and the right one recorded.
 *
 * The module writes the operation and gives back its money, which the gesture records
 * in the ledger and ties to it with `linkCashEntries`, in the same transaction.
 */

/** What is said of an operation. Its total is `amount`, or the unit price a broker shows times the quantity. */
export interface OperationSaid {
  accountId: string
  /** Left out on a fee of the account alone. */
  assetId?: string
  type: OperationType
  /** On a purchase or a sale only. */
  quantity?: string
  amount?: string
  unitPrice?: string
  operatedOn: CalendarDate
  note?: string
}

/** What is left out stays as it is. A unit price applies to the corrected quantity when there is one. */
export interface OperationEdit {
  accountId?: string
  quantity?: string
  amount?: string
  unitPrice?: string
  operatedOn?: CalendarDate
  note?: string | null
}

/** The money an operation moved, for the ledger. */
export interface CashLeg {
  operationId: string
  /** The entry to correct; null when the operation has none yet. */
  entryId: string | null
  entry: CashEntryInput
}

/** An operation and its entry in the ledger, which is nobody else's business. */
interface Kept extends Operation {
  cashEntryId: string | null
}

type Row = Omit<Operation, 'id' | 'currency' | 'movementId'>

const columns = (sql: Executor) => sql`
  id, account_id, asset_id, type, quantity, amount, currency, operated_on, note, movement_id, cash_entry_id
`

const shown = ({ cashEntryId: _, ...operation }: Kept): Operation => operation

const isTrade = (type: OperationType) => type === 'buy' || type === 'sell'

/** A decimal written plainly, without a sign, with something else than zeros. */
const ABOVE_ZERO = /^(?=.*[1-9])\d+(\.\d+)?$/
const isAboveZero = (text: string | undefined): text is string => text !== undefined && ABOVE_ZERO.test(text)

/** Whether a column that keeps so many digits before the point takes this, rounded to its decimals. */
const fits = (rounded: string, digits: number) => isAboveZero(rounded) && rounded.indexOf('.') <= digits

function keptQuantity(said: string): string {
  const rounded = quantityText(quantity(said))
  if (!fits(rounded, 12))
    throw new Refusal(
      'needs_quantity',
      'A quantity is above zero with its eight decimals, and has twelve digits at most before them',
    )
  return rounded
}

function keptAmount(said: string): string {
  const rounded = toCents(read(said))
  if (!fits(rounded, 10))
    throw new Refusal(
      'bad_amount',
      'An amount is at least a cent, and has ten digits at most before the cents',
    )
  return rounded
}

/** What a quantity comes to. A unit price that is none comes to nothing, which no operation takes. */
const totalAt = (quantity: string, unitPrice: string) =>
  isAboveZero(unitPrice) ? totalOf(quantity, unitPrice) : '0'

/** Read off the row, so that the ledger holds the same amount to the cent. */
function legOf({ id, type, accountId, operatedOn, amount, cashEntryId }: Kept): CashLeg {
  const received = type === 'sell' || type === 'dividend'
  return {
    operationId: id,
    entryId: cashEntryId,
    entry: { accountId, happenedOn: operatedOn, amount: received ? amount : `-${amount}` },
  }
}

function requireOpenInvestment({ name, behavior, closedOn }: Account): void {
  if (behavior !== 'investment')
    throw new Refusal(
      'not_an_investment_account',
      `"${name}" is not an investment account: only those carry operations`,
    )
  if (closedOn) throw new Refusal('account_closed', `"${name}" is closed: reopen it before writing to it`)
}

/** The total of an operation, however it was said. */
function totalSaid({ quantity, amount, unitPrice }: OperationSaid): string {
  if (amount !== undefined && unitPrice !== undefined) throw contradictory()
  if (unitPrice !== undefined && !isAboveZero(quantity))
    throw new Refusal('needs_quantity', 'A unit price needs the quantity it applies to')
  const total = unitPrice === undefined ? amount : totalAt(quantity!, unitPrice)
  if (!isAboveZero(total))
    throw new Refusal('bad_amount', 'An operation needs its amount, or a unit price, always above zero')
  return total
}

const contradictory = () =>
  new Refusal(
    'amount_or_unit_price',
    'Give either the total amount or the unit price, not both: they would contradict each other',
  )
const noQuantity = () =>
  new Refusal('unexpected_quantity', 'Only a buy or a sell moves a quantity, or has a unit price')

/** An operation as it is recorded. Judged in this order: of two faults, a person is always told the same one. */
function rowOf(
  said: OperationSaid,
  accounts: ReadonlyMap<string, Account>,
  assets: ReadonlySet<string>,
): Row {
  const { accountId, assetId = null, type, operatedOn, note = null } = said
  const account = accounts.get(accountId.toLowerCase())
  if (!account) throw new Refusal('account_not_found', `No account ${accountId} for this user`)
  requireOpenInvestment(account)
  const amount = totalSaid(said)
  const trade = isTrade(type)
  if (trade && !isAboveZero(said.quantity))
    throw new Refusal('needs_quantity', 'A buy or a sell needs the quantity it moved')
  if (!trade && said.quantity !== undefined) throw noQuantity()
  if (type !== 'fee' && !assetId) throw new Refusal('needs_asset', `A ${type} needs the asset it is about`)
  if (assetId && !assets.has(assetId.toLowerCase()))
    throw new Refusal('asset_not_found', `No asset ${assetId} for this user`)
  return {
    accountId: account.id,
    assetId,
    type,
    quantity: trade ? keptQuantity(said.quantity!) : null,
    amount: keptAmount(amount),
    operatedOn,
    note,
  }
}

/**
 * These accounts, held by ascending id. One that is missing or someone else's is left
 * out: its line is refused in its turn, after what is wrong on those before it.
 */
async function holdNamed(
  tx: Executor,
  userId: string,
  ids: readonly string[],
): Promise<Map<string, Account>> {
  const held = new Map<string, Account>()
  for (const id of [...new Set(ids.map((id) => id.toLowerCase()))].sort())
    try {
      for (const account of await holdAccounts(tx, userId, [id])) held.set(id, account)
    } catch (error) {
      if (!(error instanceof Refusal)) throw error
    }
  return held
}

const byLine = (trades: readonly Trade[]) =>
  Map.groupBy(trades, ({ accountId, assetId }) => `${accountId} ${assetId}`)

/** What may not go below zero on a line: the lowest it gets to on any day, and what it ends with. */
const extremes = (line: readonly Trade[]) => [quantity(lowestOf(line)), line.reduce(moved, NONE)]

/** Whether a line sells more than it holds, and goes further that way than it did. */
function sinks(after: readonly Trade[], before: readonly Trade[]): boolean {
  const were = extremes(before)
  return extremes(after).some(
    (now, i) => compareQuantities(now, NONE) < 0 && compareQuantities(now, were[i]!) < 0,
  )
}

/**
 * Runs what writes operations about these assets, and refuses with `oversold` what makes
 * any account sell one before it holds it: every average cost after that would be
 * nonsense. An account that already did, from before this was refused, stays
 * correctable: what does not make it worse goes through.
 */
async function keepingCovered<T>(
  tx: Executor,
  userId: string,
  assetIds: readonly string[],
  write: () => Promise<T>,
): Promise<T> {
  const before = byLine(await tradesOf(tx, userId, { assetIds }))
  const written = await write()
  for (const [line, after] of byLine(await tradesOf(tx, userId, { assetIds })))
    if (sinks(after, before.get(line) ?? []))
      throw new Refusal('oversold', 'That would sell more than was held at the time')
  return written
}

/**
 * Writes them in the order they are given, and gives them back in it. Each is recorded a
 * microsecond after the one before: that is all that tells apart a purchase and a sale of
 * the same day. They count from now, and not from the start of the transaction: with their
 * assets held, no other batch about one of them then falls among them.
 */
async function insert(
  tx: Executor,
  userId: string,
  rows: readonly Row[],
  movementId: string | null,
): Promise<Kept[]> {
  return await tx<Kept[]>`
    with recorded as (
      insert into investments.investment_operation
             (user_id, account_id, asset_id, type, quantity, amount, operated_on, note, movement_id, created_at)
      select ${userId}, account_id, asset_id, type, quantity, amount, operated_on, note, ${movementId}::uuid,
             statement_timestamp() + place * interval '1 microsecond'
      from unnest(${rows.map((row) => row.accountId)}::uuid[], ${rows.map((row) => row.assetId)}::uuid[],
                  ${rows.map((row) => row.type)}::text[], ${rows.map((row) => row.quantity)}::numeric[],
                  ${rows.map((row) => row.amount)}::numeric[], ${rows.map((row) => row.operatedOn)}::date[],
                  ${rows.map((row) => row.note)}::text[])
           with ordinality as said (account_id, asset_id, type, quantity, amount, operated_on, note, place)
      returning *
    )
    select ${columns(tx)} from recorded order by created_at
  `
}

async function record(
  tx: Executor,
  userId: string,
  said: readonly OperationSaid[],
  movementId: string | null = null,
): Promise<Kept[]> {
  const accounts = await holdNamed(
    tx,
    userId,
    said.map(({ accountId }) => accountId),
  )
  const assetIds = said.flatMap(({ assetId }) => assetId ?? [])
  const assets = new Set((await assetsOf(tx, userId, assetIds)).map(({ id }) => id))
  const rows = said.map((line) => rowOf(line, accounts, assets))
  await holdAssets(tx, userId, assetIds)
  return await keepingCovered(tx, userId, assetIds, () => insert(tx, userId, rows, movementId))
}

/**
 * Records what happened inside investment accounts, all of it or nothing, and gives the
 * operations in the order they were said, with the money of each one.
 *
 * The first line at fault is the one refused, and its faults come in this order:
 * `account_not_found`, `not_an_investment_account`, `account_closed`,
 * `amount_or_unit_price`, `needs_quantity` without one for a unit price, `bad_amount`,
 * `needs_quantity`, `unexpected_quantity`, `needs_asset`, `asset_not_found`, then
 * `needs_quantity` and `bad_amount` for what rounds to nothing or is too large to keep.
 * Once every line is right, `oversold`. Nothing said is `no_operations`.
 */
export async function recordOperations(
  tx: Executor,
  userId: string,
  said: readonly OperationSaid[],
): Promise<{ operations: Operation[]; cash: CashLeg[] }> {
  if (said.length === 0)
    throw new Refusal('no_operations', 'There is nothing to record: pass at least one operation')
  const recorded = await record(tx, userId, said)
  return { operations: recorded.map(shown), cash: recorded.map(legOf) }
}

/**
 * Records what an occurrence of a scheduled placement bought, with the transfer that
 * paid for it. Refuses with `movement_not_found`, then as `recordOperations` does.
 */
export async function recordPlanOperation(
  tx: Executor,
  userId: string,
  { movementId, ...said }: OperationSaid & { movementId: string },
): Promise<{ operation: Operation; cash: CashLeg }> {
  const [movement] = await getMovements(tx, userId, [movementId])
  if (!movement) throw new Refusal('movement_not_found', `No movement ${movementId} for this user`)
  const [recorded] = await record(tx, userId, [said], movement.id)
  return { operation: shown(recorded!), cash: legOf(recorded!) }
}

const missing = (id: string) => new Refusal('operation_not_found', `No operation ${id} for this user`)

async function operationOf(tx: Executor, userId: string, id: string, lock = tx``): Promise<Kept> {
  const [operation] = await tx<Kept[]>`
    select ${columns(tx)} from investments.investment_operation
    where user_id = ${userId} and id = ${id} ${lock}
  `
  if (!operation) throw missing(id)
  return operation
}

/** An operation as it stands once nobody else can change it, nor what is held of its asset, until the transaction ends. */
async function hold(tx: Executor, userId: string, { id, assetId }: Operation): Promise<Kept> {
  try {
    // The asset of an operation never changes, so it may be read before it is held.
    if (assetId) await holdAssets(tx, userId, [assetId])
  } catch (error) {
    // An asset is forgotten only once nothing names it any more: the operation went first.
    throw error instanceof Refusal ? missing(id) : error
  }
  const operation = await operationOf(tx, userId, id, tx`for update`)
  // No person can do anything about it: every operation is recorded with its entry.
  if (operation.cashEntryId === null) throw new Error(`Operation ${id} has no cash entry`)
  return operation
}

/**
 * Corrects an operation, and gives the money to correct with it: null when nothing is
 * said, and nothing is then written.
 *
 * Refuses, in this order, with `operation_not_found`, `unexpected_quantity`,
 * `needs_quantity`, `bad_amount`, `amount_or_unit_price`, `account_not_found`,
 * `not_an_investment_account`, `account_closed`, `unexpected_quantity` for a unit price,
 * `needs_quantity` and `bad_amount` for what rounds to nothing or is too large to keep,
 * then `oversold`. An operation already on a closed account stays correctable there.
 */
export async function correctOperation(
  tx: Executor,
  userId: string,
  id: string,
  edit: OperationEdit,
): Promise<{ operation: Operation; cash: CashLeg | null }> {
  // Its type never changes: the rest is read again once it is held.
  const found = await operationOf(tx, userId, id)
  if (edit.quantity !== undefined) {
    if (!isTrade(found.type)) throw noQuantity()
    if (!isAboveZero(edit.quantity)) throw new Refusal('needs_quantity', 'A quantity is always above zero')
  }
  if (edit.amount !== undefined) {
    if (!isAboveZero(edit.amount)) throw new Refusal('bad_amount', 'An amount is always above zero')
    if (edit.unitPrice !== undefined) throw contradictory()
  }
  const [arrival] = edit.accountId === undefined ? [] : await holdAccounts(tx, userId, [edit.accountId])
  const before = await hold(tx, userId, found)
  if (arrival && arrival.id !== before.accountId) requireOpenInvestment(arrival)
  if (Object.keys(edit).length === 0) return { operation: shown(before), cash: null }

  if (edit.unitPrice !== undefined && !isTrade(before.type)) throw noQuantity()
  const total =
    edit.unitPrice === undefined ? edit.amount : totalAt(edit.quantity ?? before.quantity!, edit.unitPrice)
  const row = {
    accountId: arrival?.id ?? before.accountId,
    quantity: edit.quantity === undefined ? before.quantity : keptQuantity(edit.quantity),
    amount: total === undefined ? before.amount : keptAmount(total),
    operatedOn: edit.operatedOn ?? before.operatedOn,
    note: edit.note === undefined ? before.note : edit.note,
  }
  const [after] = await keepingCovered(
    tx,
    userId,
    before.assetId ? [before.assetId] : [],
    () => tx<[Kept]>`
      update investments.investment_operation set ${tx(row)}, updated_at = now()
      where user_id = ${userId} and id = ${id}
      returning ${columns(tx)}
    `,
  )
  return { operation: shown(after), cash: legOf(after) }
}

/**
 * Removes an operation that never happened, and gives the entry of the ledger to remove
 * after it: the operation pointed at it. Refuses with `operation_not_found`, and with
 * `oversold` when a sale needed what it bought.
 */
export async function deleteOperation(tx: Executor, userId: string, id: string): Promise<string> {
  const { assetId, cashEntryId } = await hold(tx, userId, await operationOf(tx, userId, id))
  await keepingCovered(
    tx,
    userId,
    assetId ? [assetId] : [],
    () => tx`delete from investments.investment_operation where user_id = ${userId} and id = ${id}`,
  )
  return cashEntryId!
}

/**
 * Ties each of these operations to the entry the ledger has just given it. No person names
 * either: an operation that is missing, someone else's or already has an entry is a defect
 * of the caller, not a refusal.
 */
export async function linkCashEntries(
  tx: Executor,
  userId: string,
  links: readonly { operationId: string; entryId: string }[],
): Promise<void> {
  const { count } = await tx`
    update investments.investment_operation o set cash_entry_id = link.entry_id
    from unnest(${links.map(({ operationId }) => operationId)}::uuid[],
                ${links.map(({ entryId }) => entryId)}::uuid[]) as link (operation_id, entry_id)
    where o.id = link.operation_id and o.user_id = ${userId} and o.cash_entry_id is null
  `
  if (count !== links.length) throw new Error('A cash entry was recorded for an operation that takes none')
}

/** What a movement about to be deleted paid for stands without it. The gesture holds the movement. */
export async function releaseMovement(tx: Executor, userId: string, movementId: string): Promise<void> {
  await tx`
    update investments.investment_operation set movement_id = null, updated_at = now()
    where user_id = ${userId} and movement_id = ${movementId}
  `
}

/** The day of the first operation, those to come included; null without any. */
export async function firstOperationOn(sql: Executor, userId: string): Promise<CalendarDate | null> {
  const [{ first }] = await sql<[{ first: CalendarDate | null }]>`
    select min(operated_on) as first from investments.investment_operation where user_id = ${userId}
  `
  return first
}

/** Where a page stopped: what its last operation is sorted on, then what settles equals. */
interface Place {
  /** As a text; null for an operation that has none. */
  key: string | null
  operatedOn: CalendarDate
  /** The microsecond it was recorded, counted from 1970. */
  recordedAt: string
  id: string
}

/**
 * A place as the text that asks for what follows it, with the order it is a place in. The
 * digest tells one cut or altered on its way, which would otherwise start a page elsewhere
 * without a word. It protects nothing: a place only ever reads the list of who asks.
 */
function cursorAt({ field, direction }: OperationSort, { key, operatedOn, recordedAt, id }: Place): string {
  const text = JSON.stringify([field, direction, key, operatedOn, recordedAt, id])
  const digest = createHash('sha256').update(text).digest('base64url').slice(0, 8)
  return Buffer.from(text).toString('base64url') + digest
}

const PLACE =
  /^\["[a-z]+","(?:asc|desc)",(?:null|".*"),"[\d-]{10}","\d{1,16}","[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}"\]$/s

/** What a key looks like in each order: anything else would stop the query. */
const KEYS: Record<OperationSort['field'], RegExp> = {
  date: /^[\d-]{10}$/,
  type: /^[a-z]+$/,
  asset: /^[^\0]*$/,
  quantity: /^\d{1,12}\.\d{8}$/,
  amount: /^\d{1,10}\.\d{2}$/,
}

/** The calendar of the kernel has a year 0, that of Postgres does not. */
const isDay = (text: string) => !text.startsWith('0000') && parseCalendarDate(text) !== null

/** What a text of that shape holds, or nothing: a key altered on its way may not read as JSON any more. */
function partsOf(text: string) {
  try {
    return PLACE.test(text) ? JSON.parse(text) : null
  } catch {
    return null
  }
}

/** Refuses with `bad_cursor` what no page gave, or gave for another order. */
function placeIn(cursor: string, sort: OperationSort): Place {
  const parts = partsOf(Buffer.from(cursor.slice(0, -8), 'base64url').toString())
  if (parts) {
    const [, , key, operatedOn, recordedAt, id] = parts
    const isKey = key === null || (KEYS[sort.field].test(key) && (sort.field !== 'date' || isDay(key)))
    const place = { key, operatedOn, recordedAt, id }
    // Written again, it has to be the same: decoding alone skips what it cannot read.
    if (isKey && isDay(operatedOn) && cursorAt(sort, place) === cursor) return place
  }
  throw new Refusal(
    'bad_cursor',
    'Not a place in this list of operations: pass `next` back, with the same sort',
  )
}

/** What each operation is sorted on. An asset by its name: its id would rank by nothing. */
function keyOf(sql: Executor, field: OperationSort['field']) {
  switch (field) {
    case 'date':
      return sql`o.operated_on`
    case 'type':
      return sql`o.type`
    case 'asset':
      return sql`a.name`
    case 'quantity':
      return sql`o.quantity`
    case 'amount':
      return sql`o.amount`
  }
}

/** What stands after a place. Compared in SQL, in the collation the rows are sorted in. */
function beyond(sql: Executor, { direction }: OperationSort, { key, operatedOn, recordedAt, id }: Place) {
  const tied = sql`(operated_on, recorded_at, id) < (${operatedOn}, ${recordedAt}, ${id})`
  if (key === null) return sql`key is null and ${tied}`
  return sql`(key ${direction === 'asc' ? sql`>` : sql`<`} ${key} or key is null or (key = ${key} and ${tied}))`
}

/**
 * The operations of a person, of one account or of one asset, `limit` at a time. `next`,
 * passed back as `after` with the same sort, reads the following page; it is null on the
 * last one. Refuses with `bad_cursor` an `after` that no page gave, or gave for another
 * sort. A filter that is missing or someone else's finds nothing.
 *
 * What an operation does not have (the asset of a fee, the quantity of a dividend) comes
 * last whichever way the list runs. Among equals the most recent comes first, both ways
 * too: by its day, then by when it was recorded. The id closes the order, since
 * operations recorded together once shared their moment.
 */
export async function listOperations(
  sql: Executor,
  userId: string,
  { accountId, assetId }: { accountId?: string; assetId?: string },
  { sort, after, limit }: { sort: OperationSort; after?: string; limit: number },
): Promise<{ operations: Operation[]; next: string | null }> {
  // The order names `listed.key`: `key` alone is the text given back, which sorts 100 before 16.
  const rows = await sql<(Kept & { recordedAt: string; key: string | null })[]>`
    with listed as (
      select o.*, (extract(epoch from o.created_at) * 1000000)::bigint as recorded_at,
             ${keyOf(sql, sort.field)} as key
      from investments.investment_operation o
      left join investments.asset a on a.id = o.asset_id
      where o.user_id = ${userId}
        ${accountId ? sql`and o.account_id = ${accountId}` : sql``}
        ${assetId ? sql`and o.asset_id = ${assetId}` : sql``}
    )
    select ${columns(sql)}, recorded_at, key::text as key
    from listed
    ${after === undefined ? sql`` : sql`where ${beyond(sql, sort, placeIn(after, sort))}`}
    order by listed.key ${sort.direction === 'asc' ? sql`asc` : sql`desc`} nulls last,
             listed.operated_on desc, listed.created_at desc, listed.id desc
    limit ${limit + 1}
  `
  const page = rows.slice(0, limit)
  const last = rows.length > limit ? page.at(-1) : undefined
  return {
    operations: page.map(({ recordedAt: _at, key: _key, ...operation }) => shown(operation)),
    next: last ? cursorAt(sort, last) : null,
  }
}
