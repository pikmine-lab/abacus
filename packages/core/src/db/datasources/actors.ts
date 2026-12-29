import type { Actor } from '../../domain/types.ts'
import { compact, type Executor } from '../client.ts'

export interface NewActor {
  userId: string
  name: string
  activityId?: string | null
  note?: string | null
  /** Percent, what this client does to an invoice; absent means "not stated". */
  invoiceVatRate?: number | null
  invoiceWithholdingRate?: number | null
}

export async function insertActor(tx: Executor, row: NewActor): Promise<Actor> {
  const [actor] = await tx<Actor[]>`insert into actor ${tx(compact(row))} returning *`
  return actor!
}

export async function getActor(tx: Executor, userId: string, id: string): Promise<Actor | undefined> {
  const [actor] = await tx<Actor[]>`select * from actor where user_id = ${userId} and id = ${id}`
  return actor
}

export async function listActors(tx: Executor, userId: string): Promise<Actor[]> {
  return await tx<Actor[]>`select * from actor where user_id = ${userId} order by name`
}

export async function actorsByIds(tx: Executor, userId: string, ids: string[]): Promise<Actor[]> {
  if (ids.length === 0) return []
  return await tx<Actor[]>`select * from actor where user_id = ${userId} and id in ${tx(ids)}`
}

/** Case-insensitive match on the canonical name or any alias. */
export async function findActorByNameOrAlias(
  tx: Executor,
  userId: string,
  name: string,
): Promise<Actor | undefined> {
  const [actor] = await tx<Actor[]>`
    select a.* from actor a
    where a.user_id = ${userId} and lower(a.name) = lower(${name})
    union
    select a.* from actor a
    join actor_alias al on al.actor_id = a.id
    where al.user_id = ${userId} and lower(al.alias) = lower(${name})
  `
  return actor
}

/** Trigram similarity over names and aliases, best matches first. */
export async function suggestActors(
  tx: Executor,
  userId: string,
  name: string,
  limit = 5,
): Promise<(Actor & { score: number })[]> {
  return await tx<(Actor & { score: number })[]>`
    select a.*,
           greatest(similarity(a.name, ${name}), coalesce(max(similarity(al.alias, ${name})), 0)) as score
    from actor a
    left join actor_alias al on al.actor_id = a.id
    where a.user_id = ${userId}
    group by a.id
    having greatest(similarity(a.name, ${name}), coalesce(max(similarity(al.alias, ${name})), 0)) > 0.3
    order by score desc
    limit ${limit}
  `
}

export async function insertActorAlias(
  tx: Executor,
  userId: string,
  actorId: string,
  alias: string,
): Promise<void> {
  await tx`insert into actor_alias (user_id, actor_id, alias) values (${userId}, ${actorId}, ${alias})`
}

export async function moveAliases(tx: Executor, fromActorId: string, toActorId: string): Promise<void> {
  await tx`update actor_alias set actor_id = ${toActorId} where actor_id = ${fromActorId}`
}

/** Repoints every reference to an actor; used by merge. */
export async function reassignActorReferences(
  tx: Executor,
  fromActorId: string,
  toActorId: string,
): Promise<void> {
  await tx`update movement set source_actor_id = ${toActorId} where source_actor_id = ${fromActorId}`
  await tx`update movement set target_actor_id = ${toActorId} where target_actor_id = ${fromActorId}`
  await tx`update advance_share set debtor_actor_id = ${toActorId} where debtor_actor_id = ${fromActorId}`
  await tx`update commitment set actor_id = ${toActorId} where actor_id = ${fromActorId}`
}

export async function deleteActor(tx: Executor, userId: string, id: string): Promise<void> {
  await tx`delete from actor where user_id = ${userId} and id = ${id}`
}

/** An actor with the other names that resolve to it, for a screen that repairs them. */
export type ActorWithAliases = Actor & { aliases: string[] }

export async function listActorsWithAliases(tx: Executor, userId: string): Promise<ActorWithAliases[]> {
  return await tx<ActorWithAliases[]>`
    select a.*,
           coalesce(array_agg(al.alias order by al.alias) filter (where al.alias is not null), '{}') as aliases
    from actor a
    left join actor_alias al on al.actor_id = a.id
    where a.user_id = ${userId}
    group by a.id
    order by a.name
  `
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
