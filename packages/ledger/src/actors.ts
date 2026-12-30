import { type Executor, Refusal } from '@abacus/platform'
import { claim, holds, NOBODY } from './names.ts'
import { type Actor, actorOf } from './rows.ts'

/**
 * Who money comes from and goes to. A person types a name from memory, so an
 * actor also answers to aliases, and every way in looks for the actor behind a
 * name before it makes a new one: two rows for one shop split what was spent
 * there.
 */
export interface NewActor {
  name: string
  aliases?: readonly string[] | undefined
  note?: string | null | undefined
}

/** What a correction may touch; anything absent keeps its value. */
export interface ActorEdit {
  name?: string
  note?: string | null
}

/** The actor a gesture names: one it already knows, or a name that `create` allows to be new. */
export type ActorRef = { id: string } | { name: string; create: boolean }

/*
 * A person has no two actors named alike and no two aliases alike: every write
 * of one goes through `claim`, with who holds it already. An alias may still
 * repeat the name of another actor, and a name the alias of another;
 * `actorNamed` says who answers then.
 */
const named = (sql: Executor, userId: string, name: string) => sql<{ id: string }[]>`
  select id from ledger.actor where user_id = ${userId} and ${holds(sql, 'name', name)}
`
const aliased = (sql: Executor, userId: string, alias: string) => sql<{ id: string }[]>`
  select actor_id as id from ledger.actor_alias where user_id = ${userId} and ${holds(sql, 'alias', alias)}
`

/**
 * The actor answering to a name: the one that bears it before the one that has
 * it as an alias, and either as it is asked for before one recorded with blanks
 * around it.
 */
async function actorNamed(sql: Executor, userId: string, name: string): Promise<Actor | undefined> {
  const [actor] = await sql<Actor[]>`
    select a.id, a.user_id, a.name, a.note
    from ledger.actor a
    where a.user_id = ${userId} and (${holds(sql, 'name', name)} or a.id in (${aliased(sql, userId, name)}))
    order by lower(a.name) = lower(${name}) desc,
             exists (select from ledger.actor_alias where actor_id = a.id and lower(alias) = lower(${name})) desc,
             ${holds(sql, 'name', name)} desc, a.name, a.id
    limit 1
  `
  return actor
}

/**
 * The actor a name designates, or the five closest ones when none does, so the
 * caller can pick one, and keep the name as its alias, instead of creating a
 * duplicate.
 */
export async function findActor(
  sql: Executor,
  userId: string,
  name: string,
): Promise<{ match: Actor | null; suggestions: (Actor & { score: number })[] }> {
  const match = await actorNamed(sql, userId, name)
  if (match) return { match, suggestions: [] }
  const suggestions = await sql<(Actor & { score: number })[]>`
    select * from (
      select a.id, a.user_id, a.name, a.note,
             greatest(similarity(a.name, ${name}), max(similarity(al.alias, ${name}))) as score
      from ledger.actor a
      left join ledger.actor_alias al on al.actor_id = a.id
      where a.user_id = ${userId}
      group by a.id
    ) as scored
    where score > 0.3
    order by score desc, name
    limit 5
  `
  return { match: null, suggestions: [...suggestions] }
}

/**
 * The actor of a gesture, created on the way when its name is new and `create`
 * allows it: in the transaction of the gesture, so that a refused one leaves no
 * actor behind.
 *
 * Refuses with `actor_not_found` an id, with `actor_unknown` a name.
 */
export async function resolveActor(
  tx: Executor,
  userId: string,
  ref: ActorRef,
): Promise<{ actor: Actor; created: boolean }> {
  if ('id' in ref) return { actor: await actorOf(tx, userId, ref.id), created: false }
  const known = await actorNamed(tx, userId, ref.name)
  if (known) return { actor: known, created: false }
  if (!ref.create) throw new Refusal('actor_unknown', `No actor answers to "${ref.name}"`)
  return { actor: await createActor(tx, userId, { name: ref.name }), created: true }
}

/** Refuses with `actor_exists` when the name or one of the aliases is taken. */
export async function createActor(tx: Executor, userId: string, input: NewActor): Promise<Actor> {
  const taken = new Refusal('actor_exists', `An actor already uses the name or alias "${input.name}"`)
  const [actor] = await claim(
    taken,
    named(tx, userId, input.name),
    null,
    () => tx<[Actor]>`
      insert into ledger.actor (user_id, name, note)
      values (${userId}, ${input.name}, ${input.note ?? null})
      returning id, user_id, name, note
    `,
  )
  for (const alias of input.aliases ?? [])
    await claim(taken, aliased(tx, userId, alias), null, () => insertAlias(tx, userId, actor.id, alias))
  return actor
}

/**
 * Corrects what an actor says about itself. The former name does not become an
 * alias: a typo has to stop resolving, and a name that really was in use is
 * kept with `addAlias`, deliberately.
 *
 * Refuses with `actor_not_found` and `actor_exists`.
 */
export async function editActor(tx: Executor, userId: string, id: string, input: ActorEdit): Promise<Actor> {
  await actorOf(tx, userId, id)
  await claim(
    new Refusal('actor_exists', `An actor already uses the name "${input.name}"`),
    input.name === undefined ? NOBODY : named(tx, userId, input.name),
    id,
    () => tx`
      update ledger.actor
      set name = ${input.name === undefined ? tx`name` : input.name},
          note = ${input.note === undefined ? tx`note` : input.note},
          updated_at = now()
      where user_id = ${userId} and id = ${id}
    `,
  )
  return await actorOf(tx, userId, id)
}

/** One more name an actor answers to. Refuses with `actor_not_found` and `alias_taken`. */
export async function addAlias(tx: Executor, userId: string, id: string, alias: string): Promise<void> {
  const actor = await actorOf(tx, userId, id)
  await claim(aliasTaken(alias), aliased(tx, userId, alias), null, () =>
    insertAlias(tx, userId, actor.id, alias),
  )
}

const aliasTaken = (alias: string) => new Refusal('alias_taken', `"${alias}" already resolves to an actor`)

/** Only ever called inside `claim`. */
async function insertAlias(tx: Executor, userId: string, actorId: string, alias: string): Promise<void> {
  await tx`insert into ledger.actor_alias (user_id, actor_id, alias) values (${userId}, ${actorId}, ${alias})`
}

/**
 * Absorbs a duplicate: its movements and its aliases go to the kept actor, and
 * its name becomes one of them, so the duplicate cannot come back. What other
 * modules attach to the absorbed actor has to be moved first: the actor is
 * deleted here, and the database refuses to lose what still points at it.
 *
 * Refuses with `actor_not_found`, `merge_self`, and `alias_taken` when a third
 * actor already has the absorbed name as an alias.
 */
export async function mergeActors(
  tx: Executor,
  userId: string,
  input: { keepId: string; absorbedId: string },
): Promise<Actor> {
  const keep = await actorOf(tx, userId, input.keepId)
  const absorbed = await actorOf(tx, userId, input.absorbedId)
  if (keep.id === absorbed.id) throw new Refusal('merge_self', 'Cannot merge an actor into itself')

  await tx`update ledger.movement set source_actor_id = ${keep.id} where source_actor_id = ${absorbed.id}`
  await tx`update ledger.movement set target_actor_id = ${keep.id} where target_actor_id = ${absorbed.id}`
  await tx`update ledger.actor_alias set actor_id = ${keep.id} where actor_id = ${absorbed.id}`
  await tx`delete from ledger.actor where user_id = ${userId} and id = ${absorbed.id}`

  // One of the two may have had that name as an alias already.
  const [answers] = await tx`
    select from ledger.actor_alias where actor_id = ${keep.id} and lower(alias) = lower(${absorbed.name})
  `
  // An alias that only blanks tell from it does not stand in the way: this one then answers first.
  if (!answers)
    await claim(aliasTaken(absorbed.name), NOBODY, null, () =>
      insertAlias(tx, userId, keep.id, absorbed.name),
    )
  return keep
}

/** Every actor of a person by name, with the other names each answers to. */
export async function listActors(sql: Executor, userId: string): Promise<(Actor & { aliases: string[] })[]> {
  return await sql<(Actor & { aliases: string[] })[]>`
    select a.id, a.user_id, a.name, a.note,
           coalesce(array_agg(al.alias order by al.alias) filter (where al.alias is not null), '{}') as aliases
    from ledger.actor a
    left join ledger.actor_alias al on al.actor_id = a.id
    where a.user_id = ${userId}
    group by a.id
    order by a.name
  `
}
