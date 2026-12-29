import * as identity from '@abacus/identity'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { preferencesOutput } from '../queries/preferences.ts'
import { LANGUAGES } from '../vocabulary.ts'

/** Settles the language of the web interface. Null hands the choice back to the browser. */
export const setLanguage = defineEntry({
  name: 'preferences.language',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ language: z.enum(LANGUAGES).nullable() }),
  output: preferencesOutput,
  async run({ sql, context }, { language }) {
    await identity.setLanguage(sql, context.userId, language)
    return identity.preferences(sql, context.userId)
  },
})
