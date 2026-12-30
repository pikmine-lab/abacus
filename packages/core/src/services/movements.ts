import {
  correctionRateNeeds,
  correctMovement as correctLedgerMovement,
  declareMovement as declareLedgerMovement,
  deleteMovement as deleteLedgerMovement,
  rateNeedsOf as ledgerRateNeedsOf,
  type MovementEdit,
  type MovementInput,
} from '@abacus/ledger'
import type { HistoryFetcher } from '@abacus/market'
import { decimalText } from '@abacus/platform'
import { compact, db, type Executor } from '../db/client.ts'
import { sharesOfMovements } from '../db/datasources/advances.ts'
import {
  getMovement,
  listMovements as listMovementsDs,
  type MovementFilters,
  type MovementSelection,
  type MovementSortField,
  selectionTotals as selectionTotalsDs,
  settleCheck,
} from '../db/datasources/movements.ts'
import type { ShareInput } from '../domain/advance.ts'
import { DomainError, throughModule } from '../domain/errors.ts'
import type { SortChoice, SortFields } from '../domain/sort.ts'
import type { Movement, ShareState } from '../domain/types.ts'
import { currentDayOf } from './day.ts'
import { NO_RATES, type RateNeed, type Rates, writeAtRates } from './fx.ts'
import { linkMovement, releaseMovement, relinkMovement, writeRefund } from './movementLinks.ts'

export interface DeclareMovementInput {
  happenedOn: string
  /** In `currency`: euros unless another code says what was actually paid. */
  amount: number
  /**
   * ISO 4217 code of the amount as it was paid. Foreign: the movement stores
   * its EUR counter-value (the account holds euros), the original alongside.
   */
  currency?: string | undefined
  /**
   * With a foreign currency only: the euros the bank actually moved, when the
   * statement says so. Omitted, the counter-value is computed at the
   * transaction day's rate.
   */
  eurAmount?: number | undefined
  sourceAccountId?: string | undefined
  sourceActorId?: string | undefined
  targetAccountId?: string | undefined
  targetActorId?: string | undefined
  categoryId?: string | undefined
  /** Omitted: inherited from the external actor. Explicit null: none. */
  activityId?: string | null | undefined
  note?: string | undefined
  commitmentId?: string | undefined
  balanceCheckId?: string | undefined
  /**
   * Marks the expense as an advance: who owes what of it back, one share per
   * person, adding up to at most the amount.
   */
  refundShares?: ShareInput[] | undefined
  /**
   * Links this income to the advanced expense it refunds: the share of the
   * person it comes from, created for what it brings when they owed nothing
   * on it yet.
   */
  refundsMovementId?: string | undefined
  /** Links this income to one share: of an expense, or of a financing's total. */
  refundsShareId?: string | undefined
  /**
   * The commitment this income was received for: an outgoing subscription or
   * a financing, whose occurrences draw from it (see checkReserve).
   */
  reservesCommitmentId?: string | undefined
  /**
   * Incomes already declared that paid this expense back before it was: each
   * becomes the refund of its sender's share, created when they owe nothing
   * on it yet, as a correction of the income would do.
   */
  refundedBy?: string[] | undefined
  /**
   * The advance came back the same day: the refund of every share is written
   * in the same transaction, so the account balance never lies in between.
   */
  refundedNow?: boolean | undefined
  /**
   * The month this movement is about, when it is not the month it settles in:
   * "YYYY-MM" (a full date is accepted and truncated to its month). Omitted,
   * the movement counts in the month of its date, and keeps following it.
   */
  accrualMonth?: string | null | undefined
  /**
   * Out of every analysis: totals, breakdowns, monthly curve. The movement
   * still counts in every balance and in the balance check, and still shows in
   * the movement list. For what did reach the account but says nothing about
   * the flows: an insurance payout, a gift, a regularisation, money from an
   * account that is not tracked.
   */
  ghost?: boolean | undefined
  /**
   * The invoice this income pays, in full or in part. Only an income of the
   * invoice's client, in the invoice's activity and currency, can pay it, and
   * the incomes linked to one invoice never add up to more than it asks for.
   */
  invoiceId?: string | undefined
  /**
   * The VAT inside `amount`, on a movement of a VAT-registered business
   * activity: what it reclaims on an expense, what it collected on an income
   * that pays no invoice. Part of the amount, never on top of it.
   */
  vatAmount?: number | undefined
  /**
   * The card that paid an expense, or that a merchant's refund is credited
   * back to. Omitted, the account was debited directly (a direct debit, a
   * transfer order). With a deferred-debit card, `happenedOn` is the purchase
   * day: the movement is dated on the day the card's schedule debits it, and
   * the purchase day is kept alongside.
   */
  cardId?: string | undefined
}

/** What the ledger reads of a declaration or of a correction: the movement, none of its links. */
function movementSide<T extends MovementInput | MovementEdit>(
  input: Omit<DeclareMovementInput | CorrectMovementInput, 'refundShares'>,
): T {
  const { amount, eurAmount, accrualMonth } = input
  return compact({
    happenedOn: input.happenedOn,
    amount: amount === undefined ? undefined : decimalText(amount),
    currency: input.currency,
    eurAmount: eurAmount === undefined ? undefined : decimalText(eurAmount),
    sourceAccountId: input.sourceAccountId,
    sourceActorId: input.sourceActorId,
    targetAccountId: input.targetAccountId,
    targetActorId: input.targetActorId,
    categoryId: input.categoryId,
    note: input.note,
    // An empty month is no month: a form sends one.
    accrualMonth: accrualMonth === '' ? null : accrualMonth,
    ghost: input.ghost,
    cardId: input.cardId,
  }) as T
}

/** The rate a movement converts at, to read before the transaction that writes it. */
export function rateNeedsOf(
  input: Pick<
    DeclareMovementInput,
    'happenedOn' | 'currency' | 'eurAmount' | 'sourceAccountId' | 'targetAccountId'
  >,
): RateNeed[] {
  return ledgerRateNeedsOf(movementSide<MovementInput>(input))
}

/**
 * Transaction-aware variant, so other services (commitment confirmation,
 * balance adjustments) can declare a movement inside their own transaction:
 * the ledger writes it, then its links are tied to it. What it converts at was
 * read before that transaction opened (see writeAtRates).
 */
export async function declareMovementIn(
  tx: Executor,
  userId: string,
  input: DeclareMovementInput,
  rates: Rates = NO_RATES,
): Promise<Movement> {
  // A null month clears one, which only a correction does: here there is none to say.
  const said = movementSide<MovementInput>({ ...input, accrualMonth: input.accrualMonth || undefined })
  const movement = await throughModule(() => declareLedgerMovement(tx, userId, said, rates))
  if (input.balanceCheckId) await settleCheck(tx, movement.id, input.balanceCheckId)
  return await linkMovement(tx, userId, movement, input, rates)
}

export async function declareMovement(
  userId: string,
  input: DeclareMovementInput,
  history?: HistoryFetcher,
): Promise<Movement> {
  return await writeAtRates(
    () => rateNeedsOf(input),
    history,
    (tx, rates) => declareMovementIn(tx, userId, input, rates),
  )
}

export type { MovementFilters, MovementSelection }

/** Fields a correction may touch; anything absent keeps its current value. */
export interface CorrectMovementInput {
  happenedOn?: string | undefined
  /** Alone: the euros that hit the account. With `currency`: what was paid abroad. */
  amount?: number | undefined
  /**
   * Redeclares the money side, as on declaration: a foreign code converts the
   * amount at the day's rate (unless eurAmount gives the bank's figure) and
   * keeps the original alongside; 'EUR' drops a wrongly declared original.
   * Absent, the stored original is kept as it is.
   */
  currency?: string | undefined
  eurAmount?: number | undefined
  sourceAccountId?: string | null | undefined
  sourceActorId?: string | null | undefined
  targetAccountId?: string | null | undefined
  targetActorId?: string | null | undefined
  categoryId?: string | null | undefined
  activityId?: string | null | undefined
  note?: string | null | undefined
  /**
   * Who owes what of the expense, restated whole: a share kept by its person
   * keeps its refunds and its plan, null or an empty list drops them all.
   * Dropping a share that has refunds is refused here: removeShare does it,
   * by name. Absent, the stored shares are kept, and checked against the
   * corrected movement.
   */
  refundShares?: ShareInput[] | null | undefined
  /**
   * The expense this income pays back (the share of the person it comes
   * from), or the share itself: an id links it, null unlinks it, and the
   * income is then a plain income again. Absent, the stored link is kept.
   */
  refundsMovementId?: string | null | undefined
  refundsShareId?: string | null | undefined
  /** Incomes already declared to link to this expense, as on declaration. */
  refundedBy?: string[] | undefined
  /**
   * The commitment this income was received for: an id links it, null
   * unlinks it, and the income is then a plain income again. Absent, the
   * stored link is kept.
   */
  reservesCommitmentId?: string | null | undefined
  /**
   * The month the movement is about: "YYYY-MM" attaches it, null detaches it
   * (it then follows its date again). Absent, the stored one is kept, which is
   * the whole point of storing it: correcting a date must not move a month
   * that was stated on purpose.
   */
  accrualMonth?: string | null | undefined
  /** Out of every analysis, or back in. Absent, the stored value is kept. */
  ghost?: boolean | undefined
  /** The invoice this income pays: an id links it, null unlinks it. Absent, the stored link is kept. */
  invoiceId?: string | null | undefined
  /** The VAT inside the amount: a figure states it, null clears it. Absent, the stored one is kept. */
  vatAmount?: number | null | undefined
  /**
   * The card that paid: an id sets it, null says the account was debited
   * directly. Absent, the stored one is kept. On a movement paid with a
   * deferred card, `happenedOn` is the purchase day, as on declaration.
   */
  cardId?: string | null | undefined
}

/**
 * Corrects a declared movement. A declarative ledger is only as good as the
 * user's ability to fix a typo, so this exists: but it is a correction, not a
 * rewrite: the origin links (commitment, balance check) are never touched
 * here, and the merged result must satisfy the same domain rules as a fresh
 * declaration. The advance links are the exception, because they are what
 * the person sees and repairs on the movement itself: its shares, and the
 * share an income pays back.
 */
export async function correctMovement(
  userId: string,
  id: string,
  input: CorrectMovementInput,
  history?: HistoryFetcher,
): Promise<Movement> {
  return await writeAtRates(
    (sql) => correctionRateNeeds(sql, userId, id, movementSide<MovementEdit>(input)),
    history,
    (tx, rates) => correctMovementIn(tx, userId, id, input, rates),
  )
}

/**
 * Transaction-aware variant, so a schedule revision can correct the movements
 * of the installments it touches inside its own transaction. What it converts
 * at was read before that transaction opened (see writeAtRates).
 */
export async function correctMovementIn(
  tx: Executor,
  userId: string,
  id: string,
  input: CorrectMovementInput,
  rates: Rates = NO_RATES,
): Promise<Movement> {
  const before = await getMovement(tx, userId, id)
  if (!before) throw new DomainError('movement_not_found', `No movement ${id} for this user`)
  const after = await throughModule(() =>
    correctLedgerMovement(tx, userId, id, movementSide<MovementEdit>(input), rates),
  )
  return await relinkMovement(tx, userId, before, after, input, rates)
}

/** Removes a declared movement, and frees what was tied to it (see releaseMovement). */
export async function deleteMovement(userId: string, id: string): Promise<void> {
  const sql = db()
  await sql.begin(async (tx) => await deleteMovementIn(tx, userId, id))
}

/**
 * Transaction-aware variant, so dropping an installment from a plan can drop
 * the movement that paid it in the same transaction.
 */
export async function deleteMovementIn(tx: Executor, userId: string, id: string): Promise<void> {
  await releaseMovement(tx, userId, id)
  await throughModule(() => deleteLedgerMovement(tx, userId, id))
}

/**
 * What the ledger can be ordered on, and what each criterion opens on. A
 * chosen order replaces a decided one for the time of a reading: the default
 * stays the date, newest first, because a ledger is read as a history before
 * it is read as a ranking.
 *
 * The list is truncated on screen and by the tools, so the order is settled in
 * SQL: ordering the rows already fetched would rank the page and call it the
 * list, which is a false answer to "my biggest expense".
 */
export const MOVEMENT_SORTS: SortFields<MovementSortField> = {
  date: 'desc',
  counterparty: 'asc',
  account: 'asc',
  category: 'asc',
  amount: 'desc',
}

export const DEFAULT_MOVEMENT_SORT: SortChoice<MovementSortField> = { field: 'date', direction: 'desc' }

/** The ledger, each advanced expense carrying who owes what of it. */
export async function listMovements(userId: string, filters: MovementFilters = {}): Promise<Movement[]> {
  const sql = db()
  const rows = await listMovementsDs(sql, userId, filters)
  const shares = await sharesOfMovements(
    sql,
    rows.filter((m) => m.refunded !== null && m.refunded !== undefined).map((m) => m.id),
  )
  const byMovement = new Map<string, ShareState[]>()
  for (const s of shares) byMovement.set(s.movementId!, [...(byMovement.get(s.movementId!) ?? []), s])
  return rows.map((m) => {
    const own = byMovement.get(m.id)
    return own ? { ...m, shares: own } : m
  })
}

/**
 * One movement, read the way the ledger reads it: who owes what of an advance,
 * what an occurrence drew from a reserve, whether a card still has to debit
 * it. Null when this user has no such movement. Opening a movement reads it
 * alone, so its detail never costs the list a byte.
 */
export async function readMovement(userId: string, id: string): Promise<Movement | null> {
  const [movement] = await listMovements(userId, { id, limit: 1 })
  return movement ?? null
}

/** What the current filter selects, in one row: count and per-kind totals. */
export async function selectionTotals(
  userId: string,
  filters: MovementFilters = {},
): Promise<MovementSelection> {
  return await selectionTotalsDs(db(), userId, filters)
}

/**
 * The refund arrived: writes the income that pays a share back, in full or in
 * part. Everything it needs is already in the share, so a caller only says
 * what reality changed, the amount received and the day it landed.
 */
export async function refundShare(
  userId: string,
  shareId: string,
  { amount, on }: { amount?: number; on?: string } = {},
): Promise<Movement> {
  const sql = db()
  return await sql.begin(async (tx) => {
    const today = await currentDayOf(userId, tx)
    return await writeRefund(tx, userId, shareId, today, { amount, on: on ?? today })
  })
}
