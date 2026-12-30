import * as commitments from '@abacus/commitments'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { day, id } from '../fields.ts'
import { commitmentAnswer, shownCommitment } from './commitment.shared.ts'

/**
 * Moves what a commitment hits to another account, from a day, past or to come.
 * An occurrence lands on the account of its own day, however late it is
 * confirmed, and the movements already declared stay where they are.
 */
export const changeCommitmentAccount = defineEntry({
  name: 'commitment.change-account',
  kind: 'gesture',
  access: 'owner',
  input: z.object({
    id,
    accountId: id,
    /** Today unless it says otherwise. */
    effectiveOn: day.optional(),
  }),
  output: commitmentAnswer,
  async run({ sql, context: { userId, today } }, { id, accountId, effectiveOn = today }) {
    const moved = await commitments.moveAccount(sql, userId, id, accountId, effectiveOn, today)
    return { commitment: shownCommitment(moved) }
  },
})
