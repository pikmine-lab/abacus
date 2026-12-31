import {
  abs,
  amountOf,
  type CalendarDate,
  compare,
  currency,
  daysBetween,
  type Money,
  money,
  parseCalendarDate,
  round,
  subtract,
} from '@abacus/kernel'
import { type Executor, Refusal } from '@abacus/platform'
import { balanceOf } from './balance.ts'
import { correctMovement, deleteMovement, getMovements, recordMovement } from './movements.ts'
import type { LedgerMovement } from './rows.ts'
import { NOTE_MAX_LENGTH, STALE_AFTER_DAYS } from './vocabulary.ts'

/**
 * The safety net of a ledger filled by hand: the balance read at the bank, held
 * against what the entries of the account add up to. A gap means some were
 * never declared. It is settled by declaring them, or by one explicit
 * adjustment, never in silence.
 *
 * On an investment account what is checked is the cash, never the holdings:
 * their value comes from a price nobody here declares, so a gap measured
 * against it would be permanent and would say nothing of a missing entry.
 */
export interface Check {
  id: string
  accountId: string
  checkedOn: CalendarDate
  declaredBalance: string
  /** What the entries added up to when the check was taken, or last corrected. */
  computedBalance: string
  /** Declared minus computed: zero when the books matched the bank that day. */
  gap: string
  /**
   * What the check still leaves unexplained: its gap, or zero once an
   * adjustment settles it. The computed side being frozen, settling a gap never
   * shrinks `gap`: whatever counts the gaps left to settle reads this one.
   */
  openGap: string
  note: string | null
  /** The movement that settles the gap. */
  adjustmentId: string | null
}

export interface NewCheck {
  accountId: string
  /** What the bank shows: zero and below are balances too. */
  declaredBalance: string
  checkedOn: CalendarDate
  note?: string
}

/** What a correction may touch; anything absent keeps its value, a null note clears it. */
export interface CheckEdit {
  declaredBalance?: string
  checkedOn?: CalendarDate
  note?: string | null
}

export interface Settlement {
  /** Whom the missing money is put down to. */
  actorId: string
  categoryId?: string
  note?: string
  ghost?: boolean
}

const EUR = currency('EUR')
const ZERO = money('0', EUR)
/** The first balance too long for the column: it keeps ten digits before the point. */
const TOO_LARGE = money('10000000000', EUR)

const gapOf = (check: Pick<Check, 'declaredBalance' | 'computedBalance'>): Money =>
  subtract(money(check.declaredBalance, EUR), money(check.computedBalance, EUR))
const isZero = (gap: Money) => compare(gap, ZERO) === 0

type Row = Omit<Check, 'gap' | 'openGap'>

function checkFrom({ note, adjustmentId, ...row }: Row): Check {
  const gap = gapOf(row)
  return {
    ...row,
    gap: amountOf(gap),
    openGap: amountOf(adjustmentId === null ? gap : ZERO),
    note,
    adjustmentId,
  }
}

/** `m` is the movement that settles the check `c`, if any: a unique index allows no second one. */
const columns = (sql: Executor) => sql`
  c.id, c.account_id, c.checked_on, c.declared_balance, c.computed_balance, c.note, m.id as adjustment_id
`

/** Refuses with `check_not_found`. */
export async function checkOf(sql: Executor, userId: string, id: string): Promise<Check> {
  const [row] = await sql<Row[]>`
    select ${columns(sql)}
    from ledger.balance_check c left join ledger.movement m on m.balance_check_id = c.id
    where c.user_id = ${userId} and c.id = ${id}
  `
  if (!row) throw new Refusal('check_not_found', `No balance check ${id} for this user`)
  return checkFrom(row)
}

/**
 * The check, held until the transaction ends: settled meanwhile by another
 * gesture, it would be corrected as if nothing settled it. Read once it is held,
 * so that what the wait let through is seen.
 *
 * No stronger than two gestures on one check need: correcting its adjustment makes
 * Postgres verify that the check is still there, and that one holds the movement
 * already. Waiting here, it would wait for a gesture that waits for the movement.
 */
async function heldCheck(tx: Executor, userId: string, id: string): Promise<Check> {
  await tx`select from ledger.balance_check where user_id = ${userId} and id = ${id} for no key update`
  return await checkOf(tx, userId, id)
}

/** The balance as its column keeps it, to the cent. */
function declared(raw: string): string {
  const balance = round(money(raw, EUR))
  if (compare(abs(balance), TOO_LARGE) >= 0)
    throw new Refusal('invalid_input', 'A balance has ten digits before the point at most')
  return amountOf(balance)
}

function bounded(note: string | null): string | null {
  if (note !== null && [...note].length > NOTE_MAX_LENGTH)
    throw new Refusal('note_too_long', `A note holds ${NOTE_MAX_LENGTH} characters at most`)
  return note
}

/** Refuses with `account_not_found`, `note_too_long` and `invalid_input`. */
export async function recordBalanceCheck(tx: Executor, userId: string, input: NewCheck): Promise<Check> {
  const row = {
    userId,
    accountId: input.accountId,
    checkedOn: input.checkedOn,
    declaredBalance: declared(input.declaredBalance),
    computedBalance: await balanceOf(tx, userId, input.accountId, input.checkedOn),
    note: bounded(input.note ?? null),
  }
  const [recorded] = await tx<[{ id: string }]>`insert into ledger.balance_check ${tx(row)} returning id`
  return await checkOf(tx, userId, recorded.id)
}

/**
 * What a correction makes of a check. The computed side is what the entries add
 * up to now, on the day corrected: the gap says what a check recorded today
 * would say. The adjustment is left out of it, or every gap would settle itself.
 */
async function recheck(tx: Executor, userId: string, id: string, input: CheckEdit) {
  const current = await heldCheck(tx, userId, id)
  const { accountId, adjustmentId } = current
  const checkedOn = input.checkedOn ?? current.checkedOn
  const row = {
    checkedOn,
    declaredBalance: declared(input.declaredBalance ?? current.declaredBalance),
    computedBalance: await balanceOf(tx, userId, accountId, checkedOn, adjustmentId ?? undefined),
    note: input.note === undefined ? current.note : bounded(input.note),
  }
  return { row, accountId, adjustmentId, gap: gapOf(row) }
}

/**
 * What a correction would do to the adjustment of a check: move it onto the new
 * gap, remove it when nothing is left to settle, or nothing when there is none.
 * For whoever attached something to that movement, which has to be released
 * before it goes. The check is held until the transaction ends, so that the
 * plan still stands when it is carried out. Refuses what `correctBalanceCheck`
 * refuses of the check itself.
 */
export async function planCheckCorrection(
  sql: Executor,
  userId: string,
  id: string,
  input: CheckEdit,
): Promise<{ adjustmentId: string | null; becomes: 'realigned' | 'removed' | 'none' }> {
  const { adjustmentId, gap } = await recheck(sql, userId, id, input)
  if (adjustmentId === null) return { adjustmentId, becomes: 'none' }
  return { adjustmentId, becomes: isZero(gap) ? 'removed' : 'realigned' }
}

/**
 * The movement a gap stands for. A positive one is money that came in without
 * being declared, a negative one money that went out.
 */
function missing<Id extends string | null>(gap: Money, accountId: string, actorId: Id) {
  return {
    amount: amountOf(abs(gap)),
    ...(compare(gap, ZERO) > 0
      ? { sourceActorId: actorId, targetAccountId: accountId }
      : { sourceAccountId: accountId, targetActorId: actorId }),
  }
}

/** A gap that changed sign flips its adjustment: the two ends it leaves are cleared. */
const NO_ENDS = { sourceAccountId: null, sourceActorId: null, targetAccountId: null, targetActorId: null }

/**
 * Corrects a check, which is checking again (see `recheck`), and its adjustment
 * with it: moved onto the new gap and given back, or removed when nothing is
 * left to settle. What another module attached to it is released before (see
 * `planCheckCorrection`), or checked again after, by whoever owns it. Refuses
 * with `check_not_found`, `note_too_long`, `invalid_input` and what
 * `correctMovement` refuses.
 */
export async function correctBalanceCheck(
  tx: Executor,
  userId: string,
  id: string,
  input: CheckEdit,
): Promise<{ check: Check; adjustment: LedgerMovement | null }> {
  const { row, accountId, adjustmentId, gap } = await recheck(tx, userId, id, input)
  await tx`update ledger.balance_check set ${tx(row)} where user_id = ${userId} and id = ${id}`
  const [current] = adjustmentId === null ? [] : await getMovements(tx, userId, [adjustmentId])
  let adjustment: LedgerMovement | null = null
  if (current && isZero(gap)) await deleteMovement(tx, userId, current.id)
  else if (current)
    adjustment = await correctMovement(tx, userId, current.id, {
      happenedOn: row.checkedOn,
      ...NO_ENDS,
      ...missing(gap, accountId, current.targetActorId ?? current.sourceActorId),
    })
  return { check: await checkOf(tx, userId, id), adjustment }
}

/**
 * Removes a check, and its adjustment with it: that movement exists only to
 * settle this gap, and alone it would state a debit with no story. What another
 * module attached to it is released before, by whoever owns it. Refuses with
 * `check_not_found`.
 */
export async function deleteBalanceCheck(tx: Executor, userId: string, id: string): Promise<void> {
  const { adjustmentId } = await heldCheck(tx, userId, id)
  if (adjustmentId !== null) await deleteMovement(tx, userId, adjustmentId)
  await tx`delete from ledger.balance_check where user_id = ${userId} and id = ${id}`
}

/**
 * Settles a gap with one movement dated on the check, put down to an actor of
 * the person's choice.
 *
 * It is a movement like any other, so the analysis counts it: money did leave
 * the account, or reach it. `ghost` is offered rather than assumed, since only
 * the person knows which a gap is: a regularisation that explains nothing, or
 * entries that were forgotten and belong in the total of the period.
 *
 * Refuses with `check_not_found`, `no_gap`, `check_already_settled` and what
 * `declareMovement` refuses.
 */
export async function settleCheckGap(
  tx: Executor,
  userId: string,
  id: string,
  { actorId, ...said }: Settlement,
): Promise<LedgerMovement> {
  const check = await heldCheck(tx, userId, id)
  const gap = gapOf(check)
  if (isZero(gap)) throw new Refusal('no_gap', 'This balance check has no gap to settle')
  if (check.adjustmentId !== null)
    throw new Refusal(
      'check_already_settled',
      'An adjustment already settles this balance check: correct or delete that movement instead',
    )
  const movement = { happenedOn: check.checkedOn, ...missing(gap, check.accountId, actorId) }
  return await recordMovement(
    tx,
    userId,
    { note: 'Balance adjustment', ...said, ...movement },
    { balanceCheckId: id },
  )
}

/**
 * The latest check of each account, by account. `stale` when it is more than 45
 * days old; an account never checked has none here, and is as much in need of one.
 */
export async function latestChecks(
  sql: Executor,
  userId: string,
  today: CalendarDate,
): Promise<Map<string, Check & { stale: boolean }>> {
  const rows = await sql<Row[]>`
    select distinct on (c.account_id) ${columns(sql)}
    from ledger.balance_check c left join ledger.movement m on m.balance_check_id = c.id
    where c.user_id = ${userId}
    order by c.account_id, c.checked_on desc, c.created_at desc, c.id desc
  `
  return new Map(
    rows.map((row) => [
      row.accountId,
      { ...checkFrom(row), stale: daysBetween(row.checkedOn, today) > STALE_AFTER_DAYS },
    ]),
  )
}

/** Where a page stopped: the day of its last check, the microsecond it was recorded, its id. */
const POSITION = /^(\d{4}-\d{2}-\d{2})\.(\d{1,16})\.([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/

function positionFrom(after: string): { day: CalendarDate; recordedAt: string; id: string } {
  const [, on = '', recordedAt = '', id = ''] = POSITION.exec(after) ?? []
  const day = parseCalendarDate(on)
  if (!day) throw new Refusal('invalid_input', 'Not a place in the list of balance checks: pass `next` back')
  return { day, recordedAt, id }
}

/**
 * The checks of an account, or of all of them, most recent first, `limit` at a
 * time. `next`, passed back as `after`, reads the following page; null on the
 * last one. It holds a position, not a check: one that is deleted in between
 * hides none of the others. None for an account that is someone else's. Refuses
 * with `invalid_input` an `after` that no page gave.
 */
export async function listChecks(
  sql: Executor,
  userId: string,
  { accountId, after, limit }: { accountId?: string; after?: string; limit: number },
): Promise<{ checks: Check[]; next: string | null }> {
  const from = after === undefined ? null : positionFrom(after)
  // As a whole number: a date of JavaScript stops at the millisecond.
  const recordedAt = sql`(extract(epoch from c.created_at) * 1000000)::bigint`
  const rows = await sql<(Row & { recordedAt: string })[]>`
    select ${columns(sql)}, ${recordedAt} as recorded_at
    from ledger.balance_check c left join ledger.movement m on m.balance_check_id = c.id
    where c.user_id = ${userId}
      ${accountId === undefined ? sql`` : sql`and c.account_id = ${accountId}`}
      ${from ? sql`and (c.checked_on, ${recordedAt}, c.id) < (${from.day}, ${from.recordedAt}, ${from.id})` : sql``}
    order by c.checked_on desc, c.created_at desc, c.id desc
    limit ${limit + 1}
  `
  const page = rows.slice(0, limit)
  const last = rows.length > limit ? page.at(-1) : undefined
  return {
    checks: page.map(({ recordedAt: _, ...row }) => checkFrom(row)),
    next: last ? `${last.checkedOn}.${last.recordedAt}.${last.id}` : null,
  }
}
