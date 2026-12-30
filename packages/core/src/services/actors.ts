import * as ledger from '@abacus/ledger'
import { db, type Executor } from '../db/client.ts'
import {
  actorsByIds,
  countInheritingMovements,
  getActor,
  type ReattachScope,
  reattachInheritingMovements,
} from '../db/datasources/actors.ts'
import { DomainError, throughModule } from '../domain/errors.ts'
import type { Actor } from '../domain/types.ts'
import {
  type ClientTerms,
  clientTermsOf,
  type InvoiceDefaults,
  reassignActor,
  setClientTerms,
} from './clientTerms.ts'

/**
 * The gestures on an actor, for whoever still calls them here. The ledger holds
 * the actor, its aliases and the rules of its names; `clientTerms.ts` holds the
 * activity and the invoicing rates it carries. Only the reattachment of its
 * history is written in this file.
 */

/** Puts beside each actor of the ledger the terms it carries. */
async function withTerms<T extends ledger.Actor>(
  sql: Executor,
  userId: string,
  actors: readonly T[],
): Promise<(T & ClientTerms)[]> {
  const terms = await clientTermsOf(
    sql,
    userId,
    actors.map((actor) => actor.id),
  )
  // An actor merged away between the two reads has nothing left to carry.
  return actors.flatMap((actor) => {
    const carried = terms.get(actor.id)
    return carried ? [{ ...actor, ...carried }] : []
  })
}

export async function createActor(
  userId: string,
  input: {
    name: string
    aliases?: string[]
    activityId?: string | null
    note?: string | null
  } & InvoiceDefaults,
): Promise<Actor> {
  return await throughModule(() =>
    db().begin(async (tx) => {
      const actor = await ledger.createActor(tx, userId, input)
      const { leftBehind: _, ...terms } = await setClientTerms(tx, userId, actor.id, input)
      return { ...actor, ...terms }
    }),
  )
}

export async function listActors(userId: string): Promise<Actor[]> {
  return (await listActorsWithAliases(userId)).map(({ aliases: _, ...actor }) => actor)
}

/** The names of some actors, for a list naming a few rows without reading the whole referential. */
export async function actorNames(userId: string, ids: string[]): Promise<Map<string, string>> {
  const actors = await actorsByIds(db(), userId, [...new Set(ids)])
  return new Map(actors.map((a) => [a.id, a.name]))
}

/** An actor with the other names that resolve to it, for a screen that repairs them. */
export type ActorWithAliases = Actor & { aliases: string[] }

/** For the screen that repairs the referential: the aliases come with the actor. */
export async function listActorsWithAliases(userId: string): Promise<ActorWithAliases[]> {
  return await withTerms(db(), userId, await ledger.listActors(db(), userId))
}

export interface ActorResolution {
  match: Actor | null
  /** Close names to disambiguate against before creating a new actor. */
  suggestions: (Actor & { score: number })[]
}

/**
 * The normalization entry point: exact name or alias wins; otherwise close
 * matches are returned so the caller can pick one (and record the queried
 * name as an alias) instead of creating a duplicate.
 */
export async function resolveActor(userId: string, name: string): Promise<ActorResolution> {
  const found = await ledger.findActor(db(), userId, name)
  const [match] = await withTerms(db(), userId, found.match ? [found.match] : [])
  return { match: match ?? null, suggestions: await withTerms(db(), userId, found.suggestions) }
}

export async function addAlias(userId: string, actorId: string, alias: string): Promise<void> {
  await throughModule(() => ledger.addAlias(db(), userId, actorId, alias))
}

/**
 * Absorbs a duplicate: every reference moves to the kept actor and the
 * absorbed name becomes one of its aliases, so the duplicate cannot reappear.
 */
export async function mergeActors(userId: string, keepId: string, absorbedId: string): Promise<Actor> {
  return await throughModule(() =>
    db().begin(async (tx) => {
      await reassignActor(tx, userId, { keepId, absorbedId })
      const kept = await ledger.mergeActors(tx, userId, { keepId, absorbedId })
      return { ...kept, ...(await clientTermsOf(tx, userId, [kept.id])).get(kept.id)! }
    }),
  )
}

/** Fields a correction may touch; anything absent keeps its current value. */
export interface ActorEdit extends InvoiceDefaults {
  name?: string
  activityId?: string | null
  note?: string | null
}

/** What an actor correction hands back: the actor, and what it did not touch (see `setClientTerms`). */
export type EditedActor = Actor & { leftBehind: number }

/**
 * Corrects what an actor says about itself. The movements already written keep
 * the activity they were written with, as they do everywhere else: attaching a
 * new activity only counts them, so the interfaces can propose the explicit
 * gesture with the number it concerns.
 */
export async function editActor(userId: string, id: string, input: ActorEdit): Promise<EditedActor> {
  const { activityId, invoiceVatRate, invoiceWithholdingRate, ...edit } = input
  return await throughModule(() =>
    db().begin(async (tx) => {
      const actor = await ledger.editActor(tx, userId, id, edit)
      const terms = await setClientTerms(tx, userId, id, {
        activityId,
        invoiceVatRate,
        invoiceWithholdingRate,
      })
      return { ...actor, ...terms }
    }),
  )
}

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
 * editActor returns leftBehind and the interfaces propose the gesture right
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
