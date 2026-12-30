import * as module from '@abacus/commitments'
import * as z from 'zod'
import { amountOutput, dayOutput } from '../account-output.ts'
import { defineEntry } from '../entry.ts'
import { COMMITMENT_KINDS } from '../vocabulary.ts'

const commitmentNamed = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum(COMMITMENT_KINDS),
  nextDueOn: dayOutput,
  /** Financing only: what its installments add up to. */
  totalAmount: amountOutput.nullable(),
  cancelledOn: dayOutput.nullable(),
  /** Financing only: the day its last installment was paid, once nothing is due. */
  settledOn: dayOutput.nullable(),
})
export type CommitmentNamed = z.output<typeof commitmentNamed>

/**
 * The commitments of a person by their name, the ended ones included, the next
 * to fall first: what it takes to find the one a name says, or to name the one
 * an id says. Several may bear the same name. What they cost, what covers them
 * and who pays part of them back is in `commitments`, which takes longer.
 */
export const commitmentNames = defineEntry({
  name: 'commitment.names',
  kind: 'query',
  access: 'owner',
  input: z.object({}),
  output: z.object({ commitments: z.array(commitmentNamed) }),
  async run({ sql, context: { userId, today } }) {
    const listed = await module.listWithProgress(sql, userId, { on: today, activeOnly: false })
    return {
      commitments: module
        .sortCommitments(listed, { field: 'next', direction: 'asc' })
        .map(({ id, label, kind, nextDueOn, totalAmount, currency, cancelledOn, settledOn }) => ({
          ...{ id, label, kind, nextDueOn, cancelledOn, settledOn },
          totalAmount: totalAmount === null ? null : { amount: totalAmount, currency },
        })),
    }
  },
})
