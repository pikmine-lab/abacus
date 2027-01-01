import * as recoveries from '@abacus/recoveries'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { id } from '../fields.ts'

/**
 * Writes off what will never come back on a share: it stops being awaited, and
 * the expense stays whole. What already came back on it is kept.
 */
export const closeShare = defineEntry({
  name: 'share.close',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id }),
  output: z.void(),
  run: ({ sql, context: { userId } }, { id }) => recoveries.closeShare(sql, userId, id),
})
