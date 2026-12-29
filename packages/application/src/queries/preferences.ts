import * as identity from '@abacus/identity'
import type { TimeZone } from '@abacus/platform'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { LANGUAGES, RANKING_VIEWS, READINGS } from '../vocabulary.ts'

/** What the query answers with, and every gesture on a preference too. */
export const preferencesOutput = z.object({
  reading: z.enum(READINGS),
  rankingView: z.enum(RANKING_VIEWS),
  language: z.enum(LANGUAGES).nullable(),
  timeZone: z.custom<TimeZone>((value) => typeof value === 'string'),
}) satisfies z.ZodType<identity.Preferences>

/** What the person settled, completed by the defaults. */
export const preferences = defineEntry({
  name: 'preferences',
  kind: 'query',
  access: 'owner',
  input: z.object({}),
  output: preferencesOutput,
  run: ({ sql, context }) => identity.preferences(sql, context.userId),
})
