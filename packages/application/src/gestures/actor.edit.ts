import { setClientTerms } from '@abacus/core/services/clientTerms'
import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { id, name } from '../fields.ts'
import { throughLegacy } from '../legacy.ts'
import { actorOutput } from '../queries/actors.ts'
import { detailsInput } from './actor.create.ts'

/**
 * Corrects what an actor says about itself; what is absent keeps its value. The
 * former name stops leading to it: that is what fixes a typo, and a name that
 * was really in use is kept with `actor.add-alias`.
 *
 * The movements already declared keep the activity they were written with. When
 * the activity changes, `leftBehind` counts those that still carry what the
 * actor passed on before, for `actor.reattach-history` to be proposed.
 */
export const editActor = defineEntry({
  name: 'actor.edit',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id, name: name.optional(), ...detailsInput }),
  output: actorOutput.extend({ leftBehind: z.int() }),
  async run({ sql, context: { userId } }, { id, name, note, ...terms }) {
    const actor = await ledger.editActor(sql, userId, id, {
      ...(name !== undefined && { name }),
      ...(note !== undefined && { note }),
    })
    return { ...actor, ...(await throughLegacy(() => setClientTerms(sql, userId, id, terms))) }
  },
})
