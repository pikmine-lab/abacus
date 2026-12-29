import * as identity from '@abacus/identity'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { preferencesOutput } from '../queries/preferences.ts'

/**
 * Settles the time zone the person's current day is read in. Refuses with
 * `invalid_time_zone` what is not one, an empty text included. The context
 * already made keeps the day it was made with: the new one starts with the
 * next request.
 */
export const setTimeZone = defineEntry({
  name: 'preferences.time-zone',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ timeZone: z.string().max(64) }),
  output: preferencesOutput,
  async run({ sql, context }, { timeZone }) {
    await identity.setTimeZone(sql, context.userId, timeZone)
    return identity.preferences(sql, context.userId)
  },
})
