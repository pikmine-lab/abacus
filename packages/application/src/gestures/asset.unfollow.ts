import { planLinks } from '@abacus/core/services/commitmentLinks'
import * as investments from '@abacus/investments'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { id } from '../fields.ts'

/** Forgets an asset nothing happened on and no placement buys, with the prices typed for it. */
export const stopFollowing = defineEntry({
  name: 'asset.unfollow',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id }),
  output: z.void(),
  async run({ sql, context: { userId } }, { id }) {
    // What placements buy, as an image that knows only the column of the commitment left it.
    await investments.alignPlans(sql, await planLinks(sql, { userId }))
    await investments.stopFollowing(sql, userId, id)
  },
})
