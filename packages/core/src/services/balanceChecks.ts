import { balanceOf } from '@abacus/ledger'
import type { CalendarDate } from '@abacus/platform'
import { db } from '../db/client.ts'
import { getAccount } from '../db/datasources/accounts.ts'
import {
  type BalanceCheckRow,
  deleteBalanceCheckRow,
  getBalanceCheck,
  insertBalanceCheck,
  latestBalanceCheck,
  listBalanceChecks,
  updateBalanceCheckRow,
} from '../db/datasources/balanceChecks.ts'
import { movementByBalanceCheck } from '../db/datasources/movements.ts'
import { DomainError, rethrowUnique, throughModule } from '../domain/errors.ts'
import { boundedNote } from '../domain/note.ts'
import type { BalanceCheck, Movement } from '../domain/types.ts'
import { currentDayOf } from './day.ts'
import { correctMovementIn, declareMovementIn, deleteMovementIn } from './movements.ts'

export interface BalanceCheckEntry {
  check: BalanceCheck
  /** declared minus computed; zero means the books matched reality that day. */
  gap: number
  /** The adjustment that settled the gap, when one was created. */
  adjustmentId: string | null
  /**
   * What the check still leaves unexplained: its gap until an adjustment
   * settles it, zero once one does. The computed side stored on a check is
   * frozen at the moment it was taken, on purpose, so settling a gap never
   * shrinks `gap`. Anything that counts gaps outstanding reads this instead:
   * built on the raw gap, an indicator stays lit on work already done, and a
   * safety net nobody looks at any more protects nothing.
   */
  openGap: number
}

export interface BalanceCheckCorrection extends BalanceCheckEntry {
  /** What became of the adjustment that settled the previous gap. */
  adjustment: 'realigned' | 'removed' | 'none'
}

function gapOf(check: BalanceCheck): number {
  return Math.round((Number(check.declaredBalance) - Number(check.computedBalance)) * 100) / 100
}

function entryOf(row: BalanceCheckRow): BalanceCheckEntry {
  const { adjustmentId, ...check } = row
  const gap = gapOf(check)
  return { check, gap, adjustmentId, openGap: adjustmentId ? 0 : gap }
}

/**
 * The declarative safety net: compare the real balance (read in the banking
 * app) with what the recorded movements add up to. A non-zero gap means
 * undeclared movements; it is settled by declaring them or by an explicit
 * adjustment, never silently.
 *
 * On an investment account what is checked is the cash, never the holdings:
 * their value comes from a price nobody here declares, so a gap measured
 * against it would be permanent by construction and would no longer say
 * anything about a missing entry.
 */
export async function recordBalanceCheck(
  userId: string,
  accountId: string,
  declaredBalance: number,
  checkedOn?: string,
  note?: string,
): Promise<BalanceCheckEntry> {
  const sql = db()
  return await sql.begin(async (tx) => {
    const account = await getAccount(tx, userId, accountId)
    if (!account) throw new DomainError('account_not_found', `No account ${accountId} for this user`)
    const on = checkedOn ?? (await currentDayOf(userId, tx))
    const computed = await throughModule(() => balanceOf(tx, userId, accountId, on as CalendarDate))
    const check = await insertBalanceCheck(tx, {
      userId,
      accountId,
      checkedOn: on,
      declaredBalance,
      computedBalance: computed,
      note: boundedNote(note) ?? null,
    })
    return entryOf({ ...check, adjustmentId: null })
  })
}

export async function latestCheck(userId: string, accountId: string): Promise<BalanceCheckEntry | null> {
  const row = await latestBalanceCheck(db(), userId, accountId)
  return row ? entryOf(row) : null
}

/** The checks of an account (or of every account), most recent first. */
export async function listChecks(
  userId: string,
  accountId?: string,
  limit?: number,
): Promise<BalanceCheckEntry[]> {
  const rows = await listBalanceChecks(db(), userId, accountId, limit)
  return rows.map((row) => entryOf(row))
}

/** Fields a correction may touch; anything absent keeps its current value. */
export interface BalanceCheckEdit {
  declaredBalance?: number
  checkedOn?: string
  note?: string | null
}

/**
 * Corrects a recorded check. Correcting one is re-checking: the computed side
 * is recomputed from the history as it stands now, for the corrected date, so
 * the gap says what a check recorded today would say. The stored snapshot is
 * what the app computed, not an assertion of the user's, so it follows.
 *
 * The adjustment that settled the previous gap follows too: realigned on the
 * new gap, deleted when there is nothing left to settle. Left alone it would
 * state a debit nobody could trace back to anything.
 */
export async function correctBalanceCheck(
  userId: string,
  id: string,
  input: BalanceCheckEdit,
): Promise<BalanceCheckCorrection> {
  const sql = db()
  return await sql.begin(async (tx) => {
    const current = await getBalanceCheck(tx, userId, id)
    if (!current) throw new DomainError('check_not_found', `No balance check ${id} for this user`)
    const adjustment = await movementByBalanceCheck(tx, id)
    const checkedOn = input.checkedOn ?? current.checkedOn
    // The check's own adjustment is not part of what the books say happened on
    // the account: counting it would make every gap settle itself.
    const computed = await throughModule(() =>
      balanceOf(tx, userId, current.accountId, checkedOn as CalendarDate, adjustment?.id),
    )
    const check = (await updateBalanceCheckRow(tx, userId, id, {
      checkedOn,
      declaredBalance: input.declaredBalance ?? Number(current.declaredBalance),
      computedBalance: computed,
      note: input.note !== undefined ? boundedNote(input.note) : current.note,
    }))!
    const gap = gapOf(check)
    if (!adjustment) return { ...entryOf({ ...check, adjustmentId: null }), adjustment: 'none' }
    if (gap === 0) {
      await deleteMovementIn(tx, userId, adjustment.id)
      return { ...entryOf({ ...check, adjustmentId: null }), adjustment: 'removed' }
    }
    await correctMovementIn(tx, userId, adjustment.id, {
      happenedOn: checkedOn,
      ...adjustmentEndpoints(gap, check.accountId, actorOf(adjustment)),
      amount: Math.abs(gap),
    })
    return { ...entryOf({ ...check, adjustmentId: adjustment.id }), adjustment: 'realigned' }
  })
}

/**
 * Removes a check. Its adjustment goes with it: that movement exists only to
 * settle this check's gap, so on its own it would state a debit with no story.
 */
export async function deleteBalanceCheck(userId: string, id: string): Promise<void> {
  const sql = db()
  await sql.begin(async (tx) => {
    const check = await getBalanceCheck(tx, userId, id)
    if (!check) throw new DomainError('check_not_found', `No balance check ${id} for this user`)
    const adjustment = await movementByBalanceCheck(tx, id)
    if (adjustment) await deleteMovementIn(tx, userId, adjustment.id)
    await deleteBalanceCheckRow(tx, userId, id)
  })
}

/** The actor an adjustment is attributed to, whichever side it sits on. */
function actorOf(adjustment: Movement): string {
  return (adjustment.targetActorId ?? adjustment.sourceActorId)!
}

interface AdjustmentEndpoints {
  sourceAccountId: string | null
  targetActorId: string | null
  sourceActorId: string | null
  targetAccountId: string | null
}

/**
 * Which way an adjustment points. A positive gap means inflows are missing, so
 * the money comes from the actor; a negative one means outflows are, so it
 * leaves the account. A corrected gap that changed sign flips the movement,
 * which is why the unused side is an explicit null and not an omission.
 */
function adjustmentEndpoints(gap: number, accountId: string, actorId: string): AdjustmentEndpoints {
  const missingIncome = gap > 0
  return {
    sourceAccountId: missingIncome ? null : accountId,
    targetActorId: missingIncome ? null : actorId,
    sourceActorId: missingIncome ? actorId : null,
    targetAccountId: missingIncome ? accountId : null,
  }
}

/**
 * Settles a gap with an explicit, categorizable movement dated at the check,
 * against an actor of the user's choice (e.g. an "Unknown" actor).
 *
 * The adjustment is a movement like any other, so it enters the analysis:
 * money really did leave (or reach) the account. `ghost` is offered here
 * rather than assumed, because only the user knows which of the two a gap is:
 * a regularisation that explains nothing, or entries that were forgotten and
 * whose amount belongs in the period's total.
 */
export async function createAdjustment(
  userId: string,
  balanceCheckId: string,
  input: { actorId: string; categoryId?: string; note?: string; ghost?: boolean },
): Promise<Movement> {
  const sql = db()
  try {
    return await sql.begin(async (tx) => {
      const check = await getBalanceCheck(tx, userId, balanceCheckId)
      if (!check) throw new DomainError('check_not_found', `No balance check ${balanceCheckId} for this user`)
      const gap = gapOf(check)
      if (gap === 0) throw new DomainError('no_gap', 'This balance check has no gap to settle')
      const endpoints = adjustmentEndpoints(gap, check.accountId, input.actorId)
      return await declareMovementIn(tx, userId, {
        happenedOn: check.checkedOn,
        amount: Math.abs(gap),
        sourceAccountId: endpoints.sourceAccountId ?? undefined,
        targetActorId: endpoints.targetActorId ?? undefined,
        sourceActorId: endpoints.sourceActorId ?? undefined,
        targetAccountId: endpoints.targetAccountId ?? undefined,
        categoryId: input.categoryId,
        note: input.note ?? 'Balance adjustment',
        ghost: input.ghost,
        balanceCheckId,
      })
    })
  } catch (e) {
    rethrowUnique(
      e,
      'check_already_settled',
      'An adjustment already settles this balance check: correct or delete that movement instead',
    )
  }
}
