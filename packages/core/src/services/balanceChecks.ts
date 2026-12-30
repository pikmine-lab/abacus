import {
  type Check,
  checkOf,
  correctBalanceCheck as correctLedgerCheck,
  deleteBalanceCheck as deleteLedgerCheck,
  type CheckEdit as LedgerCheckEdit,
  listChecks as listLedgerChecks,
  type NewCheck,
  planCheckCorrection,
  recordBalanceCheck as recordLedgerCheck,
  type Settlement,
  settleCheckGap,
} from '@abacus/ledger'
import { decimalText } from '@abacus/platform'
import { compact, db } from '../db/client.ts'
import { getMovement } from '../db/datasources/movements.ts'
import { throughModule } from '../domain/errors.ts'
import type { BalanceCheck, Movement } from '../domain/types.ts'
import { currentDayOf } from './day.ts'
import { linkMovement, releaseMovement, relinkMovement } from './movementLinks.ts'

/**
 * The balance checks, kept by the ledger (see its checks.ts). What is added
 * here is what the ledger cannot know: the adjustment that settles a gap is a
 * movement like any other, so it may carry shares, a VAT, an activity or the
 * payment of an invoice, and these follow it when its check changes.
 */
export interface BalanceCheckEntry {
  check: BalanceCheck
  /** declared minus computed; zero means the books matched reality that day. */
  gap: number
  /** The adjustment that settled the gap, when one was created. */
  adjustmentId: string | null
  /** What the check still leaves unexplained: its gap, or zero once an adjustment settles it. */
  openGap: number
}

export interface BalanceCheckCorrection extends BalanceCheckEntry {
  /** What became of the adjustment that settled the previous gap. */
  adjustment: 'realigned' | 'removed' | 'none'
}

function entryOf(userId: string, { gap, openGap, adjustmentId, ...check }: Check): BalanceCheckEntry {
  return { check: { ...check, userId }, gap: Number(gap), adjustmentId, openGap: Number(openGap) }
}

/** Compares the real balance with what the recorded movements add up to, today unless a day is given. */
export async function recordBalanceCheck(
  userId: string,
  accountId: string,
  declaredBalance: number,
  checkedOn?: string,
  note?: string,
): Promise<BalanceCheckEntry> {
  return await db().begin(async (tx) => {
    const input = compact({
      accountId,
      declaredBalance: decimalText(declaredBalance),
      checkedOn: checkedOn ?? (await currentDayOf(userId, tx)),
      note,
    }) as NewCheck
    return entryOf(userId, await throughModule(() => recordLedgerCheck(tx, userId, input)))
  })
}

export async function latestCheck(userId: string, accountId: string): Promise<BalanceCheckEntry | null> {
  const [latest] = await listChecks(userId, accountId, 1)
  return latest ?? null
}

/** The checks of an account (or of every account), most recent first. */
export async function listChecks(
  userId: string,
  accountId?: string,
  limit = 50,
): Promise<BalanceCheckEntry[]> {
  const { checks } = await listLedgerChecks(db(), userId, { ...(accountId && { accountId }), limit })
  return checks.map((check) => entryOf(userId, check))
}

/** Fields a correction may touch; anything absent keeps its current value. */
export interface BalanceCheckEdit {
  declaredBalance?: number
  checkedOn?: string
  note?: string | null
}

/**
 * Corrects a recorded check, and the adjustment that settled its gap: realigned
 * on the new one, its links then checked against what it has become, or deleted
 * when there is nothing left to settle, once what is tied to it is released.
 */
export async function correctBalanceCheck(
  userId: string,
  id: string,
  input: BalanceCheckEdit,
): Promise<BalanceCheckCorrection> {
  const { declaredBalance } = input
  const edit = compact({
    ...input,
    declaredBalance: declaredBalance === undefined ? undefined : decimalText(declaredBalance),
  }) as LedgerCheckEdit
  return await db().begin(async (tx) => {
    const { adjustmentId, becomes } = await throughModule(() => planCheckCorrection(tx, userId, id, edit))
    const before = adjustmentId ? await getMovement(tx, userId, adjustmentId) : undefined
    if (before && becomes === 'removed') await releaseMovement(tx, userId, before.id)
    const { check, adjustment } = await throughModule(() => correctLedgerCheck(tx, userId, id, edit))
    if (before && adjustment) {
      // The balance is read a second time to correct: what was declared in between may have left a gap.
      if (becomes === 'removed') throw new Error(`The account moved while its check ${id} was corrected`)
      await relinkMovement(tx, userId, before, adjustment, {})
    }
    return { ...entryOf(userId, check), adjustment: becomes }
  })
}

/** Removes a check and its adjustment, once what is tied to that movement is released. */
export async function deleteBalanceCheck(userId: string, id: string): Promise<void> {
  await db().begin(async (tx) => {
    const { adjustmentId } = await throughModule(() => checkOf(tx, userId, id))
    if (adjustmentId) await releaseMovement(tx, userId, adjustmentId)
    await throughModule(() => deleteLedgerCheck(tx, userId, id))
  })
}

/** Settles a gap with one movement, which inherits its activity as any movement does. */
export async function createAdjustment(
  userId: string,
  balanceCheckId: string,
  input: { actorId: string; categoryId?: string; note?: string; ghost?: boolean },
): Promise<Movement> {
  return await db().begin(async (tx) => {
    const movement = await throughModule(() =>
      settleCheckGap(tx, userId, balanceCheckId, compact(input) as Settlement),
    )
    return await linkMovement(tx, userId, movement, {})
  })
}
