import { holdMovements, type LedgerMovement } from '@abacus/ledger'
import { decimalText } from '@abacus/platform'
import * as recoveries from '@abacus/recoveries'
import type { Executor } from '../db/client.ts'
import { getActor } from '../db/datasources/actors.ts'
import { getActivity, soleActivityOfAccount } from '../db/datasources/catalog.ts'
import { keepCommitments } from '../db/datasources/commitmentLinks.ts'
import { getInvoice, paidSoFar } from '../db/datasources/invoices.ts'
import {
  commitmentFedBy,
  detachOperation,
  type LinkFilters,
  linkedIds as linkedIdsDs,
  type RecoveryGap,
  recoveryGapsIn,
  roundedToCents,
  type StoredLinks,
  sharesPaidBackBy,
  storedLinks,
  type UnpaidLink,
  unpaidCommitments,
  unpaidMovements,
  writeLinks,
} from '../db/datasources/movements.ts'
import { DomainError, throughModule } from '../domain/errors.ts'
import type { Activity, Invoice } from '../domain/types.ts'

/**
 * What a movement is tied to that no module owns yet: the activity it belongs to
 * and the VAT inside it, the invoice it pays, the commitment it is an occurrence
 * of, on the column that the payments of the module double.
 *
 * The ledger writes the movement first, and its links are checked against it
 * as it then is, in the transaction of the gesture: a refusal leaves neither.
 * So a correction may change both at once in ways either alone would refuse,
 * such as lowering an amount together with the VAT inside it. The database
 * checks none of these rules.
 *
 * Who owes what, and what an income pays back or was received for, belong to the
 * module of the recoveries, which checks and records them. Two columns of the
 * movement still say the second, for what reads them there: mirrorRecovery writes
 * them in the same transaction, and catchUpLinks brings the module what an image
 * that knows only those columns wrote there.
 */
export type { LinkFilters, RecoveryGap, StoredLinks }

/** All the columns of a movement say: these links, and those the module of the recoveries records. */
export type MovementLinks = StoredLinks & recoveries.IncomeLinks

/** What is said of them. Absent on a declaration, the activity is inherited; on a correction, each is kept. */
export interface OtherLinks {
  activityId?: string | null | undefined
  /** The VAT inside the amount, never on top of it. */
  vatAmount?: number | null | undefined
  invoiceId?: string | null | undefined
  /** The commitment the movement pays: said once, when it is declared. */
  commitmentId?: string | undefined
}

const isTransfer = (movement: LedgerMovement) => movement.kind === 'transfer'

/**
 * Checks these links on a movement and gives the columns that hold them. What
 * was paid on an invoice is measured without this movement, which may already
 * count there.
 */
async function resolveOthers(tx: Executor, userId: string, movement: LedgerMovement, links: OtherLinks) {
  const invoice = links.invoiceId
    ? await checkInvoiceLink(tx, userId, movement, links.invoiceId, links.activityId)
    : null
  const activity = await activityOf(tx, userId, movement, links.activityId, invoice)
  const vatAmount = await checkVat(tx, movement, links.vatAmount ?? undefined, activity)
  return { activityId: activity?.id ?? null, vatAmount, invoiceId: invoice?.id ?? null }
}

/** Ties a movement just declared to its activity, its VAT, the invoice and the commitment it pays. */
export async function linkOthers(
  tx: Executor,
  userId: string,
  movement: LedgerMovement,
  links: OtherLinks,
): Promise<StoredLinks> {
  const columns = await resolveOthers(tx, userId, movement, links)
  await writeLinks(tx, movement.id, { ...columns, commitmentId: links.commitmentId ?? null })
  return await othersOf(tx, userId, movement.id)
}

/**
 * The same once a movement is corrected. A link the correction does not name is
 * kept, and checked against what the movement now says; the commitment it is an
 * occurrence of is never touched. What is recorded is read here, so whoever calls
 * holds the movement: correcting it did.
 *
 * A transfer drops the VAT inherited from the expense it was, and refuses one
 * given with the correction. The activity is not inherited again from a changed
 * actor or account: history stays stable unless it is set explicitly.
 */
export async function relinkOthers(
  tx: Executor,
  userId: string,
  movement: LedgerMovement,
  links: OtherLinks,
): Promise<StoredLinks> {
  const stored = await othersOf(tx, userId, movement.id)
  const keptVat = isTransfer(movement) || stored.vatAmount === null ? null : Number(stored.vatAmount)
  const columns = await resolveOthers(tx, userId, movement, {
    activityId: links.activityId === undefined ? stored.activityId : links.activityId,
    vatAmount: links.vatAmount === undefined ? keptVat : links.vatAmount,
    invoiceId: links.invoiceId === undefined ? stored.invoiceId : links.invoiceId,
  })
  await writeLinks(tx, movement.id, columns)
  return await othersOf(tx, userId, movement.id)
}

/** The investment operation a movement about to be deleted paid for stands without it. */
export async function releaseOthers(tx: Executor, userId: string, movementId: string): Promise<void> {
  await detachOperation(tx, userId, movementId)
}

/** These links of some movements, by movement; none for one that is missing or someone else's. */
export async function otherLinksOf(
  sql: Executor,
  userId: string,
  ids: readonly string[],
): Promise<Map<string, StoredLinks>> {
  const rows = await storedLinks(sql, userId, ids)
  return new Map(rows.map(({ id, ...links }) => [id, links]))
}

async function othersOf(tx: Executor, userId: string, movementId: string): Promise<StoredLinks> {
  const stored = (await otherLinksOf(tx, userId, [movementId])).get(movementId)
  if (!stored) throw new DomainError('movement_not_found', `No movement ${movementId} for this user`)
  return stored
}

/**
 * Writes on a movement what the module of the recoveries has just recorded of it,
 * in the same transaction: for what is still read on its columns, and for an image
 * that knows nothing else. Called only when a link changed: a gesture that says
 * nothing of one leaves the column alone, as it does the table. It goes away with
 * the columns, after step 8 of issue #192.
 */
export async function mirrorRecovery(
  tx: Executor,
  movementId: string,
  { refundsShareId, reservesCommitmentId }: recoveries.IncomeLinks,
): Promise<void> {
  await writeLinks(tx, movementId, { refundsShareId, reservesCommitmentId })
}

/**
 * The commitment an income was received for, for a gesture to hold before the income.
 * Writing the row of a movement twice in a transaction makes Postgres check that its
 * commitment is still there, and wait for whoever holds it. It goes away with the
 * columns, after step 8 of issue #192.
 */
export { commitmentFedBy }

/** What a gesture is about to change or to count in the recoveries. */
interface Concerned {
  /** Their own links, and what came back on the shares owed on them or paid back by them. */
  movementIds?: readonly (string | null | undefined)[]
  commitmentIds?: readonly string[]
  shareIds?: readonly (string | null | undefined)[]
}

/**
 * Brings the module what an image that knows only the columns wrote since the last
 * catch-up, for what a gesture is about to touch. That image serves beside this one
 * for the time of a deployment, and the module would otherwise ignore what it
 * recorded: a share that was paid back would be dropped, lowered or paid back
 * again, and the first of these fails when the transaction ends, on the column that
 * still names it.
 *
 * Called before the module, in the transaction of the gesture. Nothing is held nor
 * written when nothing is missing. It goes away with the columns, after step 8 of
 * issue #192.
 */
export async function catchUpLinks(
  tx: Executor,
  userId: string,
  { movementIds = [], commitmentIds = [], shareIds = [] }: Concerned,
): Promise<void> {
  const named = (ids: readonly (string | null | undefined)[]) => ids.filter((id) => typeof id === 'string')
  const concerned = { movementIds: named(movementIds), ids: named(shareIds) }
  // An income that changes is counted with the other refunds of the share it already pays back.
  concerned.ids.push(...(await sharesPaidBackBy(tx, concerned.movementIds)))
  const shares = await recoveries.sharesOn(tx, userId, { ...concerned, commitmentIds })
  const gaps = await recoveryGapsIn(tx, {
    movementIds: concerned.movementIds,
    shareIds: shares.map(({ id }) => id),
  })
  const own = gaps.filter((gap) => gap.userId === userId).map(({ movementId }) => movementId)
  if (own.length === 0) return
  await holdMovements(tx, userId, own)
  for (const { movementId, links } of await recoveryGapsIn(tx, { movementIds: own }))
    await throughModule(() => recoveries.restoreLinks(tx, userId, movementId, links))
}

/**
 * The movements that filters on links keep (`among`), or those they leave out
 * (`except`). What a movement is owed, pays back or was received for is asked to
 * the module, and crossed here with the activity and the invoice.
 */
export async function linkedIds(
  sql: Executor,
  userId: string,
  { advances, refundsShareIds, uncategorised, unlinked, activityId, commitmentId }: LinkFilters,
): Promise<{ among: string[] } | { except: string[] } | null> {
  const within = [
    ...(advances ? [await recoveries.claimsAmong(sql, userId, advances)] : []),
    ...(refundsShareIds ? [await recoveries.refundsAmong(sql, userId, refundsShareIds)] : []),
  ]
  const returned = uncategorised || unlinked ? await recoveries.returnedIncomes(sql, userId) : null
  return await linkedIdsDs(sql, userId, {
    within,
    returned,
    ...(activityId !== undefined && { activityId }),
    ...(commitmentId !== undefined && { commitmentId }),
    ...(unlinked !== undefined && { unlinked }),
  })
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

/**
 * The incomes whose columns say something else than the tables of the recoveries:
 * an image that knows only the columns wrote, changed or took away what they pay
 * back or were received for.
 */
export async function recoveryGaps(sql: Executor): Promise<RecoveryGap[]> {
  return await recoveryGapsIn(sql)
}

/**
 * One of these incomes, held until the transaction ends for the module to be told
 * (restoreLinks); null once nothing is left to say. The commitment is kept first,
 * then the movement is held, the order of the gestures. What its columns say is
 * read again after that: a gesture may have closed the gap, or deleted the
 * movement, during the wait. A commitment named meanwhile is not kept, so that link
 * is left out.
 *
 * One income a transaction: a gesture that holds one and is about to take another
 * would wait for whoever holds them all, and be waited for.
 */
export async function heldGap(tx: Executor, found: RecoveryGap): Promise<RecoveryGap | null> {
  const { userId, movementId } = found
  const kept = found.links.reservesCommitmentId
  if (kept) await keepCommitments(tx, [kept])
  await holdMovements(tx, userId, [movementId])
  const [gap] = await recoveryGapsIn(tx, { movementIds: [movementId] })
  const named = gap?.links.reservesCommitmentId
  return gap && (!named || named === kept) ? gap : null
}
