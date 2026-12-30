import { clientTermsOf } from '@abacus/core/services/clientTerms'
import * as ledger from '@abacus/ledger'
import type { Executor } from '@abacus/platform'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { name } from '../fields.ts'
import { throughLegacy } from '../legacy.ts'

/** An actor, as every entry on actors answers with it. */
export const actorOutput = z.object({
  id: z.string(),
  name: z.string(),
  note: z.string().nullable(),
  /** The activity it passes on to its movements. */
  activityId: z.string().nullable(),
  /** What this client does to an invoice, as percentages; null when not stated. */
  invoiceVatRate: z.string().nullable(),
  invoiceWithholdingRate: z.string().nullable(),
})

const namedOutput = actorOutput.extend({
  /** The other names that lead to it. */
  aliases: z.array(z.string()),
})
export type ActorWithAliases = z.output<typeof namedOutput>

/** Puts beside each actor of the ledger the activity and the rates it carries. */
export async function withClientTerms<T extends ledger.Actor>(
  sql: Executor,
  userId: string,
  actors: readonly T[],
) {
  const ids = actors.map(({ id }) => id)
  const terms = await throughLegacy(() => clientTermsOf(sql, userId, ids))
  // An actor merged away between the two reads has nothing left to carry.
  return actors.flatMap((actor) => {
    const carried = terms.get(actor.id)
    return carried ? [{ ...actor, ...carried }] : []
  })
}

/**
 * Every actor of the person, by name. With a `name`, only the one that answers
 * to it, by its name or by an alias, whatever the case; when none does,
 * `actors` is empty and `close` gives the nearest ones, the closest first, to
 * pick from before creating a duplicate.
 */
export const listActors = defineEntry({
  name: 'actors',
  kind: 'query',
  access: 'owner',
  input: z.object({ name: name.optional() }),
  output: z.object({ actors: z.array(namedOutput), close: z.array(namedOutput) }),
  async run({ sql, context: { userId } }, { name }) {
    const all = await withClientTerms(sql, userId, await ledger.listActors(sql, userId))
    if (name === undefined) return { actors: all, close: [] }
    const { match, suggestions } = await ledger.findActor(sql, userId, name)
    const among = (found: readonly ledger.Actor[]) =>
      found.flatMap(({ id }) => all.find((actor) => actor.id === id) ?? [])
    return { actors: among(match ? [match] : []), close: among(suggestions) }
  },
})
