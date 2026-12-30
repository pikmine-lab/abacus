import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { id, name } from '../fields.ts'

/** One more name that leads to an actor, so that declaring under it creates no duplicate. */
export const addAlias = defineEntry({
  name: 'actor.add-alias',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id, alias: name }),
  output: z.void(),
  run: ({ sql, context }, { id, alias }) => ledger.addAlias(sql, context.userId, id, alias),
})
