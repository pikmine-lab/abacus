import { linkOthers } from '@abacus/core/services/movementLinks'
import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { id } from '../fields.ts'
import { throughLegacy } from '../legacy.ts'
import { stated } from '../stated.ts'
import {
  actorRef,
  actorsNamed,
  createdActor,
  movementFields,
  movementOutput,
  NO_RECOVERY,
  shown,
} from './movement.shared.ts'

/**
 * Settles the gap of a check with one movement dated on it, which inherits its
 * activity as any other does. Refused for any reason, it leaves neither the
 * movement nor the actor it was put down to, when nobody knew them before.
 */
export const settleCheckGap = defineEntry({
  name: 'check-gap.settle',
  kind: 'gesture',
  access: 'owner',
  input: z.object({
    checkId: id,
    /** Whom the missing money is put down to. */
    actor: actorRef,
    categoryId: id.optional(),
    note: movementFields.note.optional(),
    /** The gap explains nothing of the flows: no analysis counts its adjustment. */
    ghost: z.boolean().optional(),
  }),
  output: z.object({ movement: movementOutput, createdActors: z.array(createdActor) }),
  async run({ sql, context: { userId } }, { checkId, actor, ...said }) {
    const actors = actorsNamed(sql, userId)
    const actorId = await actors.idOf(actor)
    const movement = await ledger.settleCheckGap(sql, userId, checkId, stated({ ...said, actorId }))
    const links = await throughLegacy(() => linkOthers(sql, userId, movement, {}))
    return { movement: shown(movement, { ...links, ...NO_RECOVERY }), createdActors: actors.created }
  },
})
