import { db } from '../db/client.ts'
import {
  countInheritingMovements,
  getActor,
  type ReattachScope,
  reattachInheritingMovements,
} from '../db/datasources/actors.ts'
import { DomainError } from '../domain/errors.ts'
import type { Actor } from '../domain/types.ts'

/**
 * What an actor passed on to its movements, once it changed: the ledger holds
 * the actor, `clientTerms.ts` the activity it carries, and this file the
 * gesture that takes its history along.
 */
export type { ReattachScope }

export interface ReattachableCount {
  count: number
  /** The day of the oldest movement concerned, when there is one. */
  since: string | null
}

/**
 * The explicit bulk gesture the movement service announces instead of
 * reclassifying history as a side effect: moves the actor's external movements
 * (expenses to it, incomes from it) onto its current activity, when they still
 * carry what it passed on to them.
 *
 * The schema does not record whether a movement's activity was inherited or
 * set on purpose, so the rule reads the values: a movement carrying no
 * activity, or the activity the actor had before the change, was inheriting;
 * one carrying any other activity was set explicitly and is never taken. The
 * former activity is only known at the moment of the change, which is why
 * setClientTerms returns leftBehind and the interfaces propose the gesture right
 * there, naming it. Called later without it, the gesture takes the movements
 * carrying no activity, and nothing else. `from` narrows it to the movements
 * from that day on. One transaction, one update.
 */
export async function reattachActorHistory(
  userId: string,
  actorId: string,
  scope: ReattachScope = {},
): Promise<number> {
  const sql = db()
  return await sql.begin(async (tx) => {
    const actor = await getActor(tx, userId, actorId)
    if (!actor) throw new DomainError('actor_not_found', `No actor ${actorId} for this user`)
    if (!actor.activityId)
      throw new DomainError(
        'actor_has_no_activity',
        `Actor "${actor.name}" has no activity to reattach its history to`,
      )
    return await reattachInheritingMovements(tx, userId, actorId, actor.activityId, inherited(actor, scope))
  })
}

/** How many movements reattachActorHistory would move, with the same scope, and since when. */
export async function countReattachableMovements(
  userId: string,
  actorId: string,
  scope: ReattachScope = {},
): Promise<ReattachableCount> {
  const sql = db()
  const actor = await getActor(sql, userId, actorId)
  if (!actor) throw new DomainError('actor_not_found', `No actor ${actorId} for this user`)
  return await countInheritingMovements(sql, userId, actorId, inherited(actor, scope))
}

/** A former activity that is the current one names nothing left behind. */
function inherited(actor: Actor, scope: ReattachScope): ReattachScope {
  return scope.previousActivityId === actor.activityId ? { from: scope.from } : scope
}
