import * as recoveries from '@abacus/recoveries'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { id } from '../fields.ts'

/** Forgets when a share was to be paid back: it is then never late, nobody having said when. */
export const dropSharePlan = defineEntry({
  name: 'share.drop-plan',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id }),
  output: z.void(),
  async run({ sql, context: { userId } }, { id }) {
    await recoveries.setShareSchedule(sql, userId, id, null)
  },
})
