import * as commitments from '@abacus/commitments'
import { reassignClient } from '@abacus/core/services/clientTerms'
import * as ledger from '@abacus/ledger'
import { reassignDebtor } from '@abacus/recoveries'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { id } from '../fields.ts'
import { actorOutput, withClientTerms } from '../queries/actors.ts'

/**
 * Absorbs a duplicate, and answers with the actor kept: its movements, the
 * shares it owes, its commitments and its invoices all go to that one, and its
 * name becomes an alias, so that the duplicate cannot come back.
 */
export const mergeActors = defineEntry({
  name: 'actor.merge',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ keepId: id, absorbedId: id }),
  output: actorOutput,
  async run({ sql, context: { userId } }, input) {
    const keep = await ledger.actorOf(sql, userId, input.keepId)
    const absorbed = await ledger.actorOf(sql, userId, input.absorbedId)
    // First what the ledger does not see: it deletes the absorbed actor. Nothing to move
    // when they are one, a merge it refuses.
    if (keep.id !== absorbed.id) {
      await commitments.reassignActor(sql, userId, absorbed.id, keep.id)
      await reassignDebtor(sql, userId, absorbed.id, keep.id)
      await reassignClient(sql, userId, absorbed.id, keep.id)
    }
    const kept = await ledger.mergeActors(sql, userId, input)
    const [actor] = await withClientTerms(sql, userId, [kept])
    if (!actor) throw new Error(`The actor ${kept.id} was lost by its own merge`)
    return actor
  },
})
