import type { Entry } from '../entry.ts'
import { addAlias } from '../gestures/actor.add-alias.ts'
import { createActor } from '../gestures/actor.create.ts'
import { editActor } from '../gestures/actor.edit.ts'
import { mergeActors } from '../gestures/actor.merge.ts'
import { listActors } from '../queries/actors.ts'

/**
 * The entries on actors. Each is exported from here, which puts it within reach
 * of the interfaces, and listed below, which puts it under the checks that go
 * through every entry.
 */
export type { ActorWithAliases } from '../queries/actors.ts'
export { addAlias, createActor, editActor, listActors, mergeActors }

export const actorEntries: readonly Entry[] = [createActor, editActor, addAlias, mergeActors, listActors]
