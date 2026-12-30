import type { Actor } from '../../domain/types.ts'
import type { Executor } from '../client.ts'

export async function getActor(tx: Executor, userId: string, id: string): Promise<Actor | undefined> {
  const [actor] = await tx<Actor[]>`select * from actor where user_id = ${userId} and id = ${id}`
  return actor
}

export async function actorsByIds(tx: Executor, userId: string, ids: string[]): Promise<Actor[]> {
  if (ids.length === 0) return []
  return await tx<Actor[]>`select * from actor where user_id = ${userId} and id in ${tx(ids)}`
}

/**
 * Repoints what names an actor outside the ledger, which moves its movements
 * and its aliases itself. Every table that references an actor is in one of the
 * two: a merge deletes the row, and the database refuses what was forgotten.
 */
export async function reassignActorReferences(
  tx: Executor,
  fromActorId: string,
  toActorId: string,
): Promise<void> {
  await tx`update advance_share set debtor_actor_id = ${toActorId} where debtor_actor_id = ${fromActorId}`
  await tx`update commitment set actor_id = ${toActorId} where actor_id = ${fromActorId}`
  await tx`update invoice set actor_id = ${toActorId} where actor_id = ${fromActorId}`
}

export async function updateActorRow(
  tx: Executor,
  userId: string,
  id: string,
  patch: Record<string, unknown>,
): Promise<Actor | undefined> {
  const [actor] = await tx<Actor[]>`
    update actor set ${tx(patch)}, updated_at = now()
    where user_id = ${userId} and id = ${id}
    returning *
  `
  return actor
}

/** Which of an actor's movements a reattachment looks at. */
export interface ReattachScope {
  /** Only the movements from this day on. */
  from?: string | undefined
  /**
   * The activity the actor was attached to before: the movements still
   * carrying it were inheriting it and come along with those carrying none.
   */
  previousActivityId?: string | null | undefined
}

/**
 * The external movements of an actor (expenses to it, incomes from it) that
 * still carry what it passed on to them: no activity, or the former one when
 * it is named. Anything else was set on purpose and is left alone.
 */
function inheritingFrom(tx: Executor, actorId: string, scope: ReattachScope) {
  return tx`
    (m.source_actor_id = ${actorId} or m.target_actor_id = ${actorId})
    and ${
      scope.previousActivityId
        ? tx`(m.activity_id is null or m.activity_id = ${scope.previousActivityId})`
        : tx`m.activity_id is null`
    }
    ${scope.from ? tx`and m.happened_on >= ${scope.from}` : tx``}
  `
}

export async function countInheritingMovements(
  tx: Executor,
  userId: string,
  actorId: string,
  scope: ReattachScope,
): Promise<{ count: number; since: string | null }> {
  const [row] = await tx<{ count: number; since: string | null }[]>`
    select count(*)::int as count, min(m.happened_on) as since
    from movement m
    where m.user_id = ${userId} and ${inheritingFrom(tx, actorId, scope)}
  `
  return row!
}

/** Returns how many movements were moved onto the activity. */
export async function reattachInheritingMovements(
  tx: Executor,
  userId: string,
  actorId: string,
  activityId: string,
  scope: ReattachScope,
): Promise<number> {
  const result = await tx`
    update movement m set activity_id = ${activityId}, updated_at = now()
    where m.user_id = ${userId} and ${inheritingFrom(tx, actorId, scope)}
  `
  return result.count
}
