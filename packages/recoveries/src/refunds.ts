import { commitmentOf, financingPaidBy } from '@abacus/commitments'
import { add, amountOf, type CalendarDate, compare, subtract } from '@abacus/kernel'
import { getMovements, type LedgerMovement, type MovementInput } from '@abacus/ledger'
import { type Executor, Refusal } from '@abacus/platform'
import { NOTHING, read } from './cents.ts'
import { holdShares, type IncomeLinks, restoreLinks, type ShareState, shareOf, sharesOn } from './rows.ts'
import { setMovementShares } from './shares.ts'

/**
 * What an income is tied to: the share it pays back, or the commitment it was
 * received for, never both.
 *
 * - A refund is an income, on an account and never on a card, from the person who
 *   owes the share; what came back on a share never adds up to more than it.
 * - Money received for a commitment feeds its reserve, which its occurrences then
 *   draw on: an income again, and never one that pays an invoice, which was earned.
 *
 * Whoever calls holds the income first, and the expense it pays back with it: the
 * links are read here, and the shares of an expense only add up right when nobody
 * states one meanwhile. A share is held here, before what came back on it is read.
 */

const NONE: IncomeLinks = { refundsShareId: null, reservesCommitmentId: null }

/** What an income pays back: a share, or an expense, the share then being the one its sender owes on it. */
type RefundTarget = { shareId: string } | { movementId: string }

/** What a gesture says of the links of an income: absent keeps one as it is, null takes it away. */
export interface IncomeSaid {
  refund?: RefundTarget | null
  reservesCommitmentId?: string | null
}

/**
 * Ties a movement the ledger has just written to what is said of it, and gives its
 * links as they now are. `changed` says whether they differ from those it had: a
 * gesture writes the columns of the movement only then.
 *
 * `before` is what the movement was, on a correction. A link nobody speaks of is
 * checked again when what it was checked on changed, and left alone otherwise: one
 * that already breaks a rule must not keep a note from being corrected.
 *
 * The refusals come in the order they are written in, the reserve before the refund:
 * of two faults, a person is always told the same one first.
 */
export async function tieIncome(
  tx: Executor,
  userId: string,
  movement: LedgerMovement,
  said: IncomeSaid,
  { paysInvoice, before }: { paysInvoice: boolean; before?: LedgerMovement },
): Promise<{ links: IncomeLinks; changed: boolean }> {
  const stored = await storedLinks(tx, movement.id)
  const unmoved = before !== undefined && MONEY_SIDE.every((field) => before[field] === movement[field])
  const keepsRefund = said.refund === undefined && unmoved
  const keepsReserve = said.reservesCommitmentId === undefined && unmoved
  const refund =
    said.refund === undefined ? stored.refundsShareId && { shareId: stored.refundsShareId } : said.refund
  const reservesCommitmentId =
    said.reservesCommitmentId === undefined ? stored.reservesCommitmentId : said.reservesCommitmentId

  if (refund && !keepsRefund && movement.cardId)
    throw new Refusal(
      'refund_has_no_card',
      'An advance is paid back to the account, never to the card that paid it',
    )
  if (reservesCommitmentId) {
    if (!keepsReserve) requirePlainIncome(movement)
    if (refund)
      throw new Refusal(
        'reserve_or_refund',
        'An income either pays back a share or feeds a commitment’s reserve, never both',
      )
    if (paysInvoice)
      throw new Refusal(
        'reserve_has_no_invoice',
        'An income paying an invoice is earned: it does not feed a commitment’s reserve',
      )
    if (reservesCommitmentId !== stored.reservesCommitmentId)
      await requireDrawable(tx, userId, reservesCommitmentId, movement.happenedOn)
  }
  let refundsShareId = stored.refundsShareId
  if (!refund) refundsShareId = null
  else if (!keepsRefund) refundsShareId = await sharePaidBack(tx, userId, movement, refund, stored)

  const links = { refundsShareId, reservesCommitmentId }
  const changed =
    refundsShareId !== stored.refundsShareId || reservesCommitmentId !== stored.reservesCommitmentId
  if (changed) await restoreLinks(tx, userId, movement.id, links)
  return { links, changed }
}

/** What the rules of a link read of the movement that carries it. */
const MONEY_SIDE = [
  'amount',
  'sourceAccountId',
  'sourceActorId',
  'targetAccountId',
  'targetActorId',
  'cardId',
] as const satisfies readonly (keyof LedgerMovement)[]

async function storedLinks(tx: Executor, movementId: string): Promise<IncomeLinks> {
  const [links] = await tx<[IncomeLinks]>`
    select (select share_id from recoveries.refund where movement_id = ${movementId}) as refunds_share_id,
           (select commitment_id from recoveries.reserve_funding where movement_id = ${movementId})
             as reserves_commitment_id
  `
  return links
}

function requirePlainIncome(movement: LedgerMovement): void {
  if (movement.cardId)
    throw new Refusal(
      'reserve_has_no_card',
      'Money received for a commitment lands on an account, never on a card',
    )
  if (movement.kind !== 'income')
    throw new Refusal(
      'reserve_is_income',
      'Only an income is received for a commitment: money coming from someone into one of your accounts',
    )
}

/**
 * The commitments whose occurrences are expenses, still running: nothing would draw
 * on money received for another one. An income received before the end keeps its
 * link, since that is what makes its remainder an income.
 */
async function requireDrawable(tx: Executor, userId: string, id: string, on: CalendarDate): Promise<void> {
  // The account it hits is not read here, so any day gives the same answer.
  const commitment = await commitmentOf(tx, userId, id, on)
  const drawable =
    commitment.kind === 'financing' ||
    (commitment.kind === 'subscription' && commitment.direction === 'outgoing')
  if (!drawable)
    throw new Refusal(
      'reserve_needs_expense',
      'Only an outgoing subscription or a financing has occurrences to draw on a reserve',
    )
  const over = commitment.cancelledOn ?? commitment.settledOn
  if (over)
    throw new Refusal(
      'commitment_over',
      `"${commitment.label}" is over since ${over}: nothing will draw on this money`,
    )
}

/** The share an income pays back, held and checked against what it brings. */
async function sharePaidBack(
  tx: Executor,
  userId: string,
  income: LedgerMovement,
  target: RefundTarget,
  stored: IncomeLinks,
): Promise<string> {
  if (income.kind !== 'income')
    throw new Refusal(
      'refund_is_income',
      'Only an income pays an advance back: money coming from someone into one of your accounts',
    )
  const shareId =
    'shareId' in target ? target.shareId : await shareOwedOn(tx, userId, target.movementId, income)
  const share = await shareOf(tx, userId, shareId)
  if (share.perOccurrence)
    throw new Refusal(
      'claim_is_a_rule',
      'This share is the rule every occurrence copies: a refund pays back the share of one occurrence, on its movement',
    )
  if (share.debtorActorId !== income.sourceActorId)
    throw new Refusal(
      'refund_other_debtor',
      'A refund comes from the person whose share it pays back: this income comes from someone else',
    )
  // Already tied to it, the income is in what came back, for what it now brings.
  const back = read(share.refunded)
  const received = share.id === stored.refundsShareId ? back : add(back, read(income.amount))
  if (compare(received, read(share.amount)) > 0)
    throw new Refusal(
      'refund_above_share',
      `This refund brings what came back on the share to ${amountOf(received)}, above the ${share.amount} owed: raise the share first, or link the income elsewhere`,
    )
  return share.id
}

/**
 * The share the sender of an income owes on an expense, or on the total of the
 * financing it is an installment of: never a second share of the same money. When
 * they owe nothing, a share of what the income brings is stated: the money came back
 * before anyone said it was owed.
 */
async function shareOwedOn(
  tx: Executor,
  userId: string,
  movementId: string,
  { sourceActorId, amount }: LedgerMovement,
): Promise<string> {
  const [expense] = await getMovements(tx, userId, [movementId])
  if (!expense) throw new Refusal('movement_not_found', `No movement ${movementId} for this user`)
  // The account it hits is not read here, so any day gives the same answer.
  const financing = await financingPaidBy(tx, userId, movementId, expense.happenedOn)
  const owed = await sharesOn(tx, userId, {
    movementIds: [movementId],
    commitmentIds: financing ? [financing.id] : [],
  })
  const theirs = (share: ShareState) => share.debtorActorId === sourceActorId
  const onExpense = owed.filter((share) => share.movementId)
  const found = onExpense.find(theirs) ?? owed.find((share) => !share.perOccurrence && theirs(share))
  if (found) return found.id

  await setMovementShares(tx, userId, expense, [
    ...onExpense.map((share) => ({ debtorActorId: share.debtorActorId, amount: share.amount })),
    { debtorActorId: sourceActorId!, amount },
  ])
  return (await sharesOn(tx, userId, { movementIds: [movementId] })).find(theirs)!.id
}

/** Takes an income off the share it pays back or the reserve it feeds, if any. Refuses with `movement_not_found`. */
export async function untie(tx: Executor, userId: string, movementId: string): Promise<void> {
  await restoreLinks(tx, userId, movementId, NONE)
}

/**
 * The income that pays a share back, for the ledger to declare: what is still owed,
 * from the person who owes it, to the account that paid, which for the total of a
 * financing is the one it hits today. Without a day, that of the purchase, even paid
 * with a deferred card, or today for a financing.
 *
 * Refuses with `claim_not_found`, and with `advance_settled` once nothing is left to
 * pay back, whatever amount is said. What the income may bring is for `tieIncome`.
 */
export async function refundDefaults(
  tx: Executor,
  userId: string,
  shareId: string,
  { amount, on }: { amount?: string; on?: CalendarDate },
  today: CalendarDate,
): Promise<MovementInput> {
  const share = await shareOf(tx, userId, shareId)
  const left = subtract(read(share.amount), read(share.refunded))
  const received = amount ?? amountOf(left)
  if (compare(left, NOTHING) <= 0 || compare(read(received), NOTHING) <= 0)
    throw new Refusal('advance_settled', 'This share has already been refunded in full')
  const [advance] = share.movementId ? await getMovements(tx, userId, [share.movementId]) : []
  return {
    happenedOn: on ?? advance?.purchasedOn ?? advance?.happenedOn ?? today,
    amount: received,
    sourceActorId: share.debtorActorId,
    targetAccountId:
      advance?.sourceAccountId ?? (await commitmentOf(tx, userId, share.commitmentId!, today)).accountId,
  }
}

/**
 * Takes away what a movement about to be deleted has here: the shares owed on it,
 * with their plans, and its own link. Refuses with `movement_not_found`, and with
 * `refunded_movement` when one of its shares was paid back: the refund would point
 * at nothing, and the person has to say which of the two is wrong.
 */
export async function releaseMovement(tx: Executor, userId: string, movementId: string): Promise<void> {
  const shares = await holdShares(tx, userId, { movementIds: [movementId] })
  if (shares.some((share) => share.lastRefundedOn !== null))
    throw new Refusal('refunded_movement', 'A refund is linked to this movement: delete the refund first')
  await untie(tx, userId, movementId)
  await tx`delete from recoveries.advance_share where user_id = ${userId} and movement_id = ${movementId}`
}
