import * as commitments from '@abacus/commitments'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { checkNote, id } from '../fields.ts'
import { JUDGMENTS } from '../vocabulary.ts'
import { commitmentAnswer, shownCommitment } from './commitment.shared.ts'

/**
 * Says what the person makes of a subscription, or of a regular income. Without
 * a note, the one it has stays; an empty one takes it away.
 */
export const judgeSubscription = defineEntry({
  name: 'subscription.judge',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id, judgment: z.enum(JUDGMENTS), note: checkNote.optional() }),
  output: commitmentAnswer,
  async run({ sql, context: { userId, today } }, { id, judgment, note }) {
    const judged = await commitments.setJudgment(sql, userId, id, judgment, note, today)
    return { commitment: shownCommitment(judged) }
  },
})
