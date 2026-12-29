import * as identity from '@abacus/identity'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { preferencesOutput } from '../queries/preferences.ts'
import { RANKING_VIEWS } from '../vocabulary.ts'

/** Settles how the Analyse screen draws its ranking. No figure moves. */
export const setRankingView = defineEntry({
  name: 'preferences.ranking-view',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ rankingView: z.enum(RANKING_VIEWS) }),
  output: preferencesOutput,
  async run({ sql, context }, { rankingView }) {
    await identity.setRankingView(sql, context.userId, rankingView)
    return identity.preferences(sql, context.userId)
  },
})
