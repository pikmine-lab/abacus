import * as commitments from '@abacus/commitments'
import { actorOf } from '@abacus/ledger'
import { compact, type Executor } from '../db/client.ts'
import {
  actorsByIds,
  countInheritingMovements,
  getActor,
  reassignActorReferences,
  updateActorRow,
} from '../db/datasources/actors.ts'
import { sharedObjects } from '../db/datasources/advances.ts'
import { getActivity } from '../db/datasources/catalog.ts'
import { DomainError, throughModule } from '../domain/errors.ts'
import type { Actor } from '../domain/types.ts'

/**
 * What an actor carries beside what the ledger keeps of it: the activity its
 * movements inherit, and what this client does to an invoice. The columns sit
 * on the ledger's row until the activity has a module of its own; the ledger
 * neither reads nor writes them.
 *
 * Each function takes part in the transaction of the gesture, next to the call
 * that creates, corrects or merges the actor.
 */
export type ClientTerms = Pick<Actor, 'activityId' | 'invoiceVatRate' | 'invoiceWithholdingRate'>

/**
 * What a client does to an invoice, as defaults the invoice copies: the VAT it
 * bears and the withholding it keeps back for the tax office. Both depend on
 * the payer, which is why they live on the actor rather than on the activity.
 */
export interface InvoiceDefaults {
  /** Percent, or null for "not stated". */
  invoiceVatRate?: number | null | undefined
  invoiceWithholdingRate?: number | null | undefined
}

/** What a declaration or a correction states; anything absent keeps its value. */
export interface ClientTermsEdit extends InvoiceDefaults {
  activityId?: string | null | undefined
}

/** The terms of some actors, by their id; one of someone else is left out. */
export async function clientTermsOf(
  sql: Executor,
  userId: string,
  ids: readonly string[],
): Promise<Map<string, ClientTerms>> {
  const actors = await actorsByIds(sql, userId, [...new Set(ids)])
  return new Map(actors.map((actor) => [actor.id, termsIn(actor)]))
}

function termsIn({ activityId, invoiceVatRate, invoiceWithholdingRate }: Actor): ClientTerms {
  return { activityId, invoiceVatRate, invoiceWithholdingRate }
}

/**
 * Writes the terms stated, and gives them all back with `leftBehind`: the past
 * movements still carrying what the actor passed on before (no activity, or its
 * former one) once its activity changed to a new one, zero otherwise. They are
 * reattached by reattachActorHistory, on request.
 *
 * Refuses with `bad_rate`, `actor_not_found` and `activity_not_found`.
 */
export async function setClientTerms(
  tx: Executor,
  userId: string,
  actorId: string,
  { activityId, invoiceVatRate, invoiceWithholdingRate }: ClientTermsEdit,
): Promise<ClientTerms & { leftBehind: number }> {
  for (const rate of [invoiceVatRate, invoiceWithholdingRate])
    if (rate != null && !(rate >= 0 && rate <= 100))
      throw new DomainError('bad_rate', `${rate} is not a percentage`)
  const current = await getActor(tx, userId, actorId)
  if (!current) throw new DomainError('actor_not_found', `No actor ${actorId} for this user`)
  if (activityId && !(await getActivity(tx, userId, activityId)))
    throw new DomainError('activity_not_found', `No activity ${activityId} for this user`)

  const stated = compact({ activityId, invoiceVatRate, invoiceWithholdingRate })
  const actor =
    Object.keys(stated).length > 0 ? (await updateActorRow(tx, userId, actorId, stated))! : current
  const attached = actor.activityId !== null && actor.activityId !== current.activityId
  const leftBehind = attached
    ? (await countInheritingMovements(tx, userId, actorId, { previousActivityId: current.activityId })).count
    : 0
  return { ...termsIn(actor), leftBehind }
}

/**
 * The part of a merge the ledger does not see: the shares the absorbed actor
 * owes, its commitments and its invoices go to the kept one. It comes before
 * the ledger's own merge, which deletes the absorbed actor.
 *
 * Refuses with `actor_not_found` and `merge_shares_overlap`.
 */
export async function reassignActor(
  tx: Executor,
  userId: string,
  input: { keepId: string; absorbedId: string },
): Promise<void> {
  const [keep, absorbed] = await throughModule(async () => [
    await actorOf(tx, userId, input.keepId),
    await actorOf(tx, userId, input.absorbedId),
  ])
  // Nothing to move: the ledger refuses this merge.
  if (keep.id === absorbed.id) return
  // A person owes once on one thing: two shares of the merged pair on the
  // same expense would become one, and adding up two shares that carry
  // their own refunds is the person's call, not the merge's.
  if ((await sharedObjects(tx, absorbed.id, keep.id)) > 0)
    throw new DomainError(
      'merge_shares_overlap',
      `"${absorbed.name}" and "${keep.name}" both owe a share of the same advance: restate it as one share before merging`,
    )
  await commitments.reassignActor(tx, userId, absorbed.id, keep.id)
  await reassignActorReferences(tx, absorbed.id, keep.id)
}
