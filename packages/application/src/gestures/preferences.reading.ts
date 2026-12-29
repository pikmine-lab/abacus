import * as identity from '@abacus/identity'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { preferencesOutput } from '../queries/preferences.ts'
import { READINGS } from '../vocabulary.ts'

/** Settles which month the person counts a movement in. */
export const setReading = defineEntry({
  name: 'preferences.reading',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ reading: z.enum(READINGS) }),
  output: preferencesOutput,
  async run({ sql, context }, { reading }) {
    await identity.setReading(sql, context.userId, reading)
    return identity.preferences(sql, context.userId)
  },
})
