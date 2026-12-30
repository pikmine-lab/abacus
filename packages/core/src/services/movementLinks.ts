import * as commitments from '@abacus/commitments'
import { correctMovement, declareMovement, type LedgerMovement, type RateLookup } from '@abacus/ledger'
import { type CalendarDate, decimalText } from '@abacus/platform'
import type { Executor } from '../db/client.ts'
import { getActor } from '../db/datasources/actors.ts'
import { getShareForUpdate, sharesOfMovement, sharesOfMovements } from '../db/datasources/advances.ts'
import { getActivity, soleActivityOfAccount } from '../db/datasources/catalog.ts'
import { keepCommitments } from '../db/datasources/commitmentLinks.ts'
import { getInvoice, paidSoFar } from '../db/datasources/invoices.ts'
import {
  detachFromMovement,
  getMovement,
  hasRefunds,
  holdMovement,
  type LinkFilters,
  type ListedLinks,
  linkedIds,
  listedLinks,
  type MovementLinks,
  movementLinks,
  roundedToCents,
  type UnpaidLink,
  unpaidCommitments,
  unpaidMovements,
  writeLinks,
} from '../db/datasources/movements.ts'
import type { ShareInput } from '../domain/advance.ts'
import { DomainError, throughModule } from '../domain/errors.ts'
import type { Activity, Invoice, Movement, ShareState } from '../domain/types.ts'
import { refundShareFor, setMovementSharesIn } from './advances.ts'
import { currentDayOf } from './day.ts'
import { NO_RATES } from './fx.ts'

/**
 * What a movement is tied to and the ledger knows nothing of: the activity it
 * belongs to and the VAT inside it, the invoice it pays, the commitment it is
 * an occurrence of or was received for, the share it refunds and those it
 * carries.
 *
 * The ledger writes the movement first, and its links are checked against it
 * as it then is, in the transaction of the gesture: a refusal leaves neither.
 * So a correction may change both at once in ways either alone would refuse,
 * such as lowering an amount together with the VAT inside it. The database
 * checks none of these rules.
 */
export interface DeclaredLinks {
  /** Omitted: inherited (see activityOf). Explicit null: none. */
  activityId?: string | null | undefined
  /** The VAT inside the amount, never on top of it. */
  vatAmount?: number | undefined
  invoiceId?: string | undefined
  commitmentId?: string | undefined
  reservesCommitmentId?: string | undefined
  /** The share this income pays back, or the expense whose share it is. */
  refundsShareId?: string | undefined
  refundsMovementId?: string | undefined
  /** Who owes what of this expense. */
  refundShares?: ShareInput[] | undefined
  /** The incomes, already declared, that pay this expense back. */
  refundedBy?: string[] | undefined
  /** Every share came back the same day: their refunds are written too. */
  refundedNow?: boolean | undefined
}

/** What a correction says of the links: absent keeps one as it is, null takes it away. */
export interface CorrectedLinks {
  activityId?: string | null | undefined
  vatAmount?: number | null | undefined
  invoiceId?: string | null | undefined
  reservesCommitmentId?: string | null | undefined
  refundsShareId?: string | null | undefined
  refundsMovementId?: string | null | undefined
  refundShares?: ShareInput[] | null | undefined
  refundedBy?: string[] | undefined
}

/** The links to check on a movement, whole. */
type Links = Pick<
  DeclaredLinks,
  'activityId' | 'vatAmount' | 'invoiceId' | 'reservesCommitmentId' | 'refundsShareId' | 'refundsMovementId'
>

/** The links the ledger's row carries for the modules that will own them. */
export type { LinkFilters, MovementLinks }
export { linkedIds }

const isTransfer = (movement: LedgerMovement) => movement.kind === 'transfer'

/**
 * Checks the links of a movement and gives the columns that hold them. What
 * they add up to elsewhere (paid on an invoice, back on a share) is measured
 * without this movement, which may already count there.
 */
async function resolveLinks(
  tx: Executor,
  userId: string,
  movement: LedgerMovement,
  links: Links,
  /** On a correction: the reserve the movement fed until now. */
  storedReserve: string | null,
) {
  if (movement.cardId && (links.refundsShareId || links.refundsMovementId))
    throw new DomainError(
      'refund_has_no_card',
      'An advance is paid back to the account, never to the card that paid it',
    )
  await checkReserve(tx, userId, movement, links, storedReserve)
  const refundsShareId = await refundShareFor(
    tx,
    userId,
    {
      sourceActorId: movement.sourceActorId ?? undefined,
      targetAccountId: movement.targetAccountId ?? undefined,
      amount: Number(movement.amount),
    },
    links,
    movement.id,
  )
  const invoice = links.invoiceId
    ? await checkInvoiceLink(tx, userId, movement, links.invoiceId, links.activityId)
    : null
  const activity = await activityOf(tx, userId, movement, links.activityId, invoice)
  const vatAmount = await checkVat(tx, movement, links.vatAmount, activity)
  return {
    activityId: activity?.id ?? null,
    vatAmount,
    invoiceId: invoice?.id ?? null,
    reservesCommitmentId: links.reservesCommitmentId ?? null,
    refundsShareId,
  }
}

/**
 * The activity a movement belongs to, settled when it is written and never
 * again. Explicit wins, and an explicit null means "none". Absent, it is
 * inherited from the invoice the income pays first (that is the sphere the
 * money was earned in, whatever the client is filed under today), then from the
 * external actor (a client carries its activity), then from the account the
 * money touched: the one an expense left, the one an income reached. That last
 * step only decides when the account carries a single activity: an account two
 * activities live on designates neither, so the movement is left without one
 * and is corrected by hand, rather than credited to whichever of them happened
 * to be first. A transfer inherits nothing from its accounts, because the
 * transfer between an activity's account and a personal one is precisely the
 * owner paying themselves, and it belongs to neither side. History is never
 * reclassified when an actor changes activity or an account changes hands: that
 * is an explicit correction, movement by movement.
 */
async function activityOf(
  tx: Executor,
  userId: string,
  movement: LedgerMovement,
  said: string | null | undefined,
  invoice: Invoice | null,
): Promise<Activity | null> {
  const activityId =
    said !== undefined ? said : (invoice?.activityId ?? (await inheritedActivity(tx, userId, movement)))
  if (!activityId) return null
  const activity = await getActivity(tx, userId, activityId)
  if (!activity) throw new DomainError('activity_not_found', `No activity ${activityId} for this user`)
  // A deferred card's purchase belongs to the activity it was made under,
  // whatever day the card debits it.
  if (activity.closedOn && (movement.purchasedOn ?? movement.happenedOn) > activity.closedOn)
    throw new DomainError(
      'activity_closed',
      `Activity "${activity.name}" is closed since ${activity.closedOn}: a later movement belongs to the activity that followed it`,
    )
  return activity
}

async function inheritedActivity(
  tx: Executor,
  userId: string,
  movement: LedgerMovement,
): Promise<string | null> {
  if (isTransfer(movement)) return null
  const actor = await getActor(tx, userId, (movement.targetActorId ?? movement.sourceActorId)!)
  const touched = (movement.sourceAccountId ?? movement.targetAccountId)!
  return actor?.activityId ?? (await soleActivityOfAccount(tx, touched)) ?? null
}

/**
 * Money received for a commitment feeds its reserve: an income, from
 * someone, into an account, for an outgoing subscription or a financing, the
 * only commitments whose occurrences are expenses to draw on. It is no refund
 * of a share and pays no invoice, each of which would count the money a second
 * time. A commitment already over has nothing left to draw: a new link to it
 * is refused, while an income linked before it ended keeps its link through
 * any correction, since that is what makes its remainder an income.
 */
async function checkReserve(
  tx: Executor,
  userId: string,
  movement: LedgerMovement,
  links: Links,
  stored: string | null,
): Promise<void> {
  if (!links.reservesCommitmentId) return
  if (movement.cardId)
    throw new DomainError(
      'reserve_has_no_card',
      'Money received for a commitment lands on an account, never on a card',
    )
  if (movement.kind !== 'income')
    throw new DomainError(
      'reserve_is_income',
      'Only an income is received for a commitment: money coming from someone into one of your accounts',
    )
  if (links.refundsShareId || links.refundsMovementId)
    throw new DomainError(
      'reserve_or_refund',
      'An income either pays back a share or feeds a commitment’s reserve, never both',
    )
  if (links.invoiceId)
    throw new DomainError(
      'reserve_has_no_invoice',
      'An income paying an invoice is earned: it does not feed a commitment’s reserve',
    )
  // The account it hits is not read here, so any day gives the same answer.
  const { reservesCommitmentId } = links
  const commitment = await throughModule(() =>
    commitments.commitmentOf(tx, userId, reservesCommitmentId, movement.happenedOn),
  )
  const drawable =
    commitment.kind === 'financing' ||
    (commitment.kind === 'subscription' && commitment.direction === 'outgoing')
  if (!drawable)
    throw new DomainError(
      'reserve_needs_expense',
      'Only an outgoing subscription or a financing has occurrences to draw on a reserve',
    )
  if (links.reservesCommitmentId !== stored && (commitment.cancelledOn || commitment.settledOn))
    throw new DomainError(
      'commitment_over',
      `"${commitment.label}" is over since ${commitment.cancelledOn ?? commitment.settledOn}: nothing will draw on this money`,
    )
}

/**
 * The VAT inside a movement is a figure only where a regime reclaims it: on an
 * expense or an income of a VAT-registered business activity. Anywhere else
 * nothing would ever read it (the measures leave it out when the activity
 * reclaims none) while it would still look like a declared fact, so it is
 * refused rather than stored and forgotten. Gives it as the column keeps it:
 * it is compared with the amount once rounded, as the amount already is.
 */
async function checkVat(
  tx: Executor,
  movement: LedgerMovement,
  vat: number | undefined,
  activity: Activity | null,
): Promise<string | null> {
  if (vat === undefined) return null
  if (isTransfer(movement))
    throw new DomainError('transfer_has_no_vat', 'An internal transfer carries no VAT')
  const kept = vat >= 0 ? await roundedToCents(tx, decimalText(vat)) : null
  if (kept === null || Number(kept) > Number(movement.amount))
    throw new DomainError(
      'vat_outside_amount',
      `The VAT (${vat}) is inside the amount (${movement.amount}), so it cannot exceed it`,
    )
  if (activity?.kind !== 'business' || !activity.vatRegistered)
    throw new DomainError(
      'vat_needs_registered_activity',
      'Only a movement of a VAT-registered business activity states the VAT inside it',
    )
  return kept
}

/**
 * An income pays an invoice only when everything about it agrees with the
 * invoice: it comes from the invoice's client, into an account, in the
 * invoice's currency and activity, on an invoice not cancelled, and what the
 * linked incomes add up to never exceeds what the invoice asks for. Partial
 * payments are the ordinary case; an overpayment is a typo or another
 * invoice, never something to record here.
 */
async function checkInvoiceLink(
  tx: Executor,
  userId: string,
  movement: LedgerMovement,
  invoiceId: string,
  activityId: string | null | undefined,
): Promise<Invoice> {
  const invoice = await getInvoice(tx, userId, invoiceId)
  if (!invoice) throw new DomainError('invoice_not_found', `No invoice ${invoiceId} for this user`)
  if (movement.kind !== 'income')
    throw new DomainError('invoice_needs_income', 'Only an income can pay an invoice')
  if (movement.sourceActorId !== invoice.actorId)
    throw new DomainError('invoice_other_client', 'An invoice is paid by the client it was issued to')
  if (activityId !== undefined && activityId !== invoice.activityId)
    throw new DomainError(
      'invoice_other_activity',
      'An income paying an invoice belongs to the invoice’s activity',
    )
  if (invoice.cancelledOn)
    throw new DomainError('invoice_cancelled', `This invoice was cancelled on ${invoice.cancelledOn}`)
  const paidIn = movement.originalCurrency ?? 'EUR'
  if (paidIn !== invoice.currency)
    throw new DomainError(
      'invoice_currency_mismatch',
      `This invoice is in ${invoice.currency}: an income paying it is declared in ${invoice.currency}`,
    )
  const paid = Number(await paidSoFar(tx, invoice.id, movement.id))
  const received = Number(movement.originalAmount ?? movement.amount)
  const remaining = Number(invoice.receivableAmount) - paid
  if (received > remaining + 0.005)
    throw new DomainError(
      'invoice_overpaid',
      `This income (${received}) exceeds what is left to receive on the invoice (${remaining.toFixed(2)})`,
    )
  return invoice
}

/**
 * Ties to a movement the ledger has just declared what the person says of it:
 * its columns, then the shares it carries, then the incomes that paid it back,
 * already declared or written now.
 */
export async function linkMovement(
  tx: Executor,
  userId: string,
  movement: LedgerMovement,
  links: DeclaredLinks,
  rates: RateLookup = NO_RATES,
): Promise<Movement> {
  const columns = await resolveLinks(tx, userId, movement, links, null)
  const linked = await writeLinks(tx, movement.id, { ...columns, commitmentId: links.commitmentId ?? null })
  await setMovementSharesIn(tx, userId, linked, links.refundShares)
  await takeRefunds(tx, userId, movement.id, links.refundedBy, rates)
  if (links.refundedNow) {
    if (!links.refundShares?.length)
      throw new DomainError(
        'not_an_advance',
        'Only an advance can be refunded on the spot: state who owes what',
      )
    const today = await currentDayOf(userId, tx)
    for (const share of await sharesOfMovement(tx, movement.id))
      await writeRefund(tx, userId, share.id, today, {})
  }
  return movement.cardStatementId ? { ...linked, awaitingDebit: movement.awaitingDebit } : linked
}

/** Makes each of these incomes the refund of its sender's share of an expense. */
async function takeRefunds(
  tx: Executor,
  userId: string,
  movementId: string,
  incomes: string[] | undefined,
  rates: RateLookup,
): Promise<void> {
  for (const id of incomes ?? []) {
    const before = await getMovement(tx, userId, id)
    // Nothing of the movement changes: its rules are checked again all the same.
    const after = await throughModule(() => correctMovement(tx, userId, id, {}, rates))
    await relinkMovement(tx, userId, before!, after, { refundsMovementId: movementId }, rates)
  }
}

/**
 * Settles the links of a movement the ledger has just corrected, `before`
 * being what it was. A link the correction does not name is kept, and checked
 * against what the movement now says; the commitment it is an occurrence of is
 * never touched. A transfer drops the VAT inherited from the expense it was,
 * and refuses one given with the correction.
 *
 * The stored activity is not inherited again from a changed actor or account:
 * history stays stable unless the activity is set explicitly.
 */
export async function relinkMovement(
  tx: Executor,
  userId: string,
  before: Movement,
  after: LedgerMovement,
  links: CorrectedLinks,
  rates: RateLookup = NO_RATES,
): Promise<Movement> {
  const keptVat = isTransfer(after) || before.vatAmount === null ? undefined : Number(before.vatAmount)
  const refund =
    links.refundsShareId !== undefined || links.refundsMovementId !== undefined
      ? {
          refundsShareId: links.refundsShareId ?? undefined,
          refundsMovementId: links.refundsMovementId ?? undefined,
        }
      : { refundsShareId: before.refundsShareId ?? undefined }
  const keep = (said: string | null | undefined, stored: string | null) =>
    (said === undefined ? stored : said) ?? undefined
  const columns = await resolveLinks(
    tx,
    userId,
    after,
    {
      // Explicit null keeps "no activity" from being inherited again.
      activityId: links.activityId === undefined ? before.activityId : links.activityId,
      vatAmount: links.vatAmount === undefined ? keptVat : (links.vatAmount ?? undefined),
      invoiceId: keep(links.invoiceId, before.invoiceId),
      reservesCommitmentId: keep(links.reservesCommitmentId, before.reservesCommitmentId),
      ...refund,
    },
    before.reservesCommitmentId,
  )
  const linked = await writeLinks(tx, after.id, columns)
  await setMovementSharesIn(
    tx,
    userId,
    linked,
    links.refundShares === null ? [] : (links.refundShares ?? undefined),
  )
  await takeRefunds(tx, userId, after.id, links.refundedBy, rates)
  await throughModule(() => commitments.realignInstallment(tx, userId, after))
  return linked
}

/**
 * Frees what is tied to a movement about to be deleted, so that nothing is left
 * to the foreign keys: its shares go with it, the investment operation it paid
 * for stands without it, and the commitment it paid no longer counts it. The
 * caller holds that commitment, and deletes several movements by ascending id.
 *
 * Refused while another movement refunds one of its shares: the refund would be
 * left pointing at nothing, and the person has to decide which of the two is
 * wrong.
 */
export async function releaseMovement(tx: Executor, userId: string, id: string): Promise<void> {
  const movement = await getMovement(tx, userId, id)
  if (!movement) throw new DomainError('movement_not_found', `No movement ${id} for this user`)
  // The movement before its payment, as the catch-up of the payments takes them.
  // Only one that paid a commitment: whoever deletes the adjustment of a balance
  // check holds that check first, and may not hold it yet.
  if (movement.commitmentId) await holdMovement(tx, id)
  if (await hasRefunds(tx, id))
    throw new DomainError('refunded_movement', 'A refund is linked to this movement: delete the refund first')
  await detachFromMovement(tx, id)
  await throughModule(() => commitments.releaseMovement(tx, userId, id))
}

/**
 * The movements tied to a commitment that its module does not know they paid:
 * an image that ignores the table of the payments wrote them. Both are kept
 * until the transaction ends, so that none is deleted before its payment is
 * recorded, the commitments first: a gesture that holds one may be about to
 * delete a movement that paid it, and each would wait for the other. So a link
 * written meanwhile to another commitment, which is not kept, is left out.
 */
export async function unpaidLinks(tx: Executor): Promise<UnpaidLink[]> {
  const kept = await unpaidCommitments(tx)
  await keepCommitments(tx, kept)
  return await unpaidMovements(tx, kept)
}

/** The links of these movements, by movement; none for one that is missing or someone else's. */
export async function linksOf(
  sql: Executor,
  userId: string,
  ids: readonly string[],
): Promise<Map<string, MovementLinks>> {
  const rows = await movementLinks(sql, userId, ids)
  return new Map(rows.map(({ id, ...links }) => [id, links]))
}

/**
 * What a page of the list says of each of its movements beside what the ledger
 * keeps: its links, what came back of an advance and who owes what of it, what
 * an occurrence drew from a reserve. Two queries, whatever the page holds.
 */
export async function listedLinksOf(
  sql: Executor,
  userId: string,
  ids: readonly string[],
): Promise<Map<string, ListedLinks & { shares: ShareState[] }>> {
  const rows = await listedLinks(sql, userId, ids)
  const shares = await sharesOfMovements(
    sql,
    rows.map(({ id }) => id),
  )
  const owed = Map.groupBy(shares, ({ movementId }) => movementId)
  return new Map(rows.map(({ id, ...links }) => [id, { ...links, shares: owed.get(id) ?? [] }]))
}

/**
 * The income that brings a share back: it lands on the account that paid,
 * comes from the person who owed it, and defaults to what they still owe. One
 * place decides that, because the web panel, the MCP and an advance refunded
 * on the spot must all write the same movement.
 */
export async function writeRefund(
  tx: Executor,
  userId: string,
  shareId: string,
  today: CalendarDate,
  { amount, on }: { amount?: number | undefined; on?: string | undefined },
): Promise<Movement> {
  const share = await getShareForUpdate(tx, userId, shareId)
  if (!share) throw new DomainError('claim_not_found', `No share ${shareId} for this user`)
  const owed = Number(share.amount) - Number(share.refunded)
  const received = amount ?? Math.round(owed * 100) / 100
  if (!(received > 0))
    throw new DomainError('advance_settled', 'This share has already been refunded in full')
  const advance = share.movementId ? await getMovement(tx, userId, share.movementId) : undefined
  const targetAccountId =
    advance?.sourceAccountId ?? (await accountOfFinancing(tx, userId, share.commitmentId!, today))
  const income = await throughModule(() =>
    declareMovement(tx, userId, {
      // Paid with a deferred card, the advance is dated on its debit: the
      // person who owed it paid back on the day of the purchase, straight to the
      // account, never to the card.
      happenedOn: (on ?? advance?.purchasedOn ?? advance?.happenedOn ?? today) as CalendarDate,
      amount: decimalText(received),
      sourceActorId: share.debtorActorId,
      targetAccountId,
    }),
  )
  return await linkMovement(tx, userId, income, { refundsShareId: share.id })
}

/** The account a financing hits on a day, which is where what is owed on its total comes back. */
async function accountOfFinancing(
  tx: Executor,
  userId: string,
  id: string,
  on: CalendarDate,
): Promise<string> {
  const { accountId } = await throughModule(() => commitments.commitmentOf(tx, userId, id, on))
  return accountId
}
