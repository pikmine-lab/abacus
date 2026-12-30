import { reassignActor } from '@abacus/core/services/clientTerms'
import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { id } from '../fields.ts'
import { throughLegacy } from '../legacy.ts'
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
    // First what the ledger does not see: it deletes the absorbed actor.
    await throughLegacy(() => reassignActor(sql, userId, input))
    const kept = await ledger.mergeActors(sql, userId, input)
    const [actor] = await withClientTerms(sql, userId, [kept])
    if (!actor) throw new Error(`The actor ${kept.id} was lost by its own merge`)
    return actor
  },
})
