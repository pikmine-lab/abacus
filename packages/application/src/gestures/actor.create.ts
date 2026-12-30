import { setClientTerms } from '@abacus/core/services/clientTerms'
import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { defineEntry, refusedWith } from '../entry.ts'
import { id, name, note } from '../fields.ts'
import { throughLegacy } from '../legacy.ts'
import { actorOutput } from '../queries/actors.ts'

const rate = z
  .number()
  .refine((value) => value >= 0 && value <= 100, refusedWith('bad_rate', 'Not a percentage'))
  .meta({ minimum: 0, maximum: 100 })

/** What is said of an actor beside its names: absent, it is not stated; null clears it. */
export const detailsInput = {
  note: note.nullable().optional(),
  /** The activity it passes on to its movements. */
  activityId: id.nullable().optional(),
  /** What this client does to an invoice, in percent, copied onto each new one. */
  invoiceVatRate: rate.nullable().optional(),
  invoiceWithholdingRate: rate.nullable().optional(),
}

/**
 * Declares someone money comes from or goes to. A name or an alias that already
 * leads to an actor is refused: two actors for one shop split what was spent
 * there.
 */
export const createActor = defineEntry({
  name: 'actor.create',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ name, aliases: z.array(name).max(100).optional(), ...detailsInput }),
  output: actorOutput,
  async run({ sql, context: { userId } }, { name, aliases, note, ...terms }) {
    const actor = await ledger.createActor(sql, userId, { name, aliases, note })
    return { ...actor, ...(await throughLegacy(() => setClientTerms(sql, userId, actor.id, terms))) }
  },
})
