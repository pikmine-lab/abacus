'use server'

import { addAlias, createActor, editActor, mergeActors } from '@abacus/application'
import { DomainError } from '@abacus/core/domain/errors'
import {
  countReattachableMovements,
  type ReattachableCount,
  reattachActorHistory,
} from '@abacus/core/services/actors'
import {
  checkFields,
  checkRates,
  type FormState,
  numbersOf,
  opt,
  refreshAll,
  refusal,
  requireUserId,
  str,
} from '@/lib/actions/shared'
import { requestContext } from '@/lib/request-context'

/**
 * Corrects an actor. The former name is replaced, not kept as an alias: a typo
 * has to stop resolving. A name that really was in use gets added as an alias
 * instead, deliberately.
 */
export interface ActorFormState extends FormState {
  /** Past movements a changed activity did not touch, for the form to point at the gesture that does. */
  leftBehind?: number
}

export async function editActorAction(_prev: ActorFormState, formData: FormData): Promise<ActorFormState> {
  const context = await requestContext()
  const n = await numbersOf(formData)
  const invalid = {
    ...(await checkFields(formData, [{ name: 'name' }])),
    ...(await checkRates(formData, ['invoiceVatRate', 'invoiceWithholdingRate'])),
  }
  if (Object.keys(invalid).length > 0) return { fields: invalid }
  let leftBehind: number
  try {
    ;({ leftBehind } = await editActor(context, {
      id: str(formData, 'actorId'),
      name: str(formData, 'name'),
      activityId: opt(formData, 'activityId') ?? null,
      note: opt(formData, 'note') ?? null,
      invoiceVatRate: n.optNum('invoiceVatRate') ?? null,
      invoiceWithholdingRate: n.optNum('invoiceWithholdingRate') ?? null,
    }))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true, leftBehind }
}

/** What the reattach confirmation announces, refreshed as its scope changes. */
export async function countReattachableAction(
  actorId: string,
  from: string | undefined,
  previousActivityId: string | null,
): Promise<ReattachableCount> {
  const userId = await requireUserId()
  try {
    return await countReattachableMovements(userId, actorId, { from, previousActivityId })
  } catch (e) {
    // An actor that vanished meanwhile has nothing to reattach, and the
    // gesture behind this count says so itself if it is still attempted.
    if (e instanceof DomainError) return { count: 0, since: null }
    throw e
  }
}

/**
 * The explicit gesture that reclassifies an actor's history onto its
 * activity; the service says what it takes and what it leaves.
 */
export async function reattachActorHistoryAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  try {
    await reattachActorHistory(userId, str(formData, 'actorId'), {
      from: opt(formData, 'from'),
      previousActivityId: opt(formData, 'previousActivityId') ?? null,
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * Records another name that resolves to this actor. The correction panel
 * replaces a name; this keeps one, which is the difference between a typo and
 * a name that was really in use.
 */
export async function addAliasAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  const invalid = await checkFields(formData, [{ name: 'alias' }])
  if (invalid) return { fields: invalid }
  try {
    await addAlias(context, { id: str(formData, 'actorId'), alias: str(formData, 'alias') })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * Absorbs this actor into another: the whole history moves and its name becomes
 * an alias of the one kept, so the duplicate cannot come back through a
 * declaration. The only gesture here that rewrites what is already recorded.
 */
export async function mergeActorsAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  const invalid = await checkFields(formData, [{ name: 'keepId' }])
  if (invalid) return { fields: invalid }
  try {
    await mergeActors(context, { keepId: str(formData, 'keepId'), absorbedId: str(formData, 'actorId') })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function createActorAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  const invalid = await checkFields(formData, [{ name: 'name' }])
  if (invalid) return { fields: invalid }
  try {
    await createActor(context, { name: str(formData, 'name') })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}
