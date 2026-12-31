import * as recoveries from '@abacus/recoveries'
import * as z from 'zod'
import { amountOutput, dayOutput } from '../account-output.ts'
import { defineEntry } from '../entry.ts'

/** One payment of the plan its debtor gave, or what is left of it. */
const payment = z.object({ dueOn: dayOutput, amount: amountOutput })

const openClaim = z.object({
  id: z.string(),
  debtorActorId: z.string(),
  /** What is owed of it, what came back, and what is left: never nothing, a claim back in full is not awaited. */
  amount: amountOutput,
  refunded: amountOutput,
  remaining: amountOutput,
  lastRefundedOn: dayOutput.nullable(),
  /** Where its refunds land: the account that paid, or the one the financing hits today. */
  accountId: z.string(),
  /** The expense it was advanced on; null when it is on a financing. */
  movement: z
    .object({
      id: z.string(),
      happenedOn: dayOutput,
      /** Deferred card only: the day of the purchase. */
      purchasedOn: dayOutput.nullable(),
      /** Who was paid. */
      actorId: z.string().nullable(),
      amount: amountOutput,
      note: z.string().nullable(),
    })
    .nullable(),
  /** The financing it is a part of the total of; null when it is on an expense. */
  commitment: z.object({ id: z.string(), label: z.string(), totalAmount: amountOutput }).nullable(),
  /** When the debtor said they would pay, in the order they said it; empty when they did not. */
  plan: z.array(payment),
  /** The first payment not covered yet by what came back, with what is left of it; null without a plan. */
  nextDue: payment.nullable(),
  /** What the plan expected by today and has not come back: zero when on time, or without a plan. */
  late: amountOutput,
})
export type OpenClaim = z.output<typeof openClaim>

/** A claim is always in euros: a part of an expense, or of a financing, which only one in euros takes. */
const euros = (amount: string) => ({ amount, currency: 'EUR' })

/**
 * Every claim still awaited today, one per person and per thing advanced, and
 * what they come to: an expense several people owe on is as many claims, each
 * paid back and late on its own. The oldest first, by the day of the purchase or
 * of the next installment of the financing.
 *
 * The part someone owes of each occurrence of a commitment is not one: it is on
 * the expense of each occurrence, once paid.
 */
export const openClaims = defineEntry({
  name: 'claims.open',
  kind: 'query',
  access: 'owner',
  input: z.object({}),
  output: z.object({ claims: z.array(openClaim), total: amountOutput }),
  async run({ sql, context: { userId, today } }) {
    const claims = await recoveries.openClaims(sql, userId, today)
    return {
      claims: claims.map(({ movement, commitment, nextDue, ...claim }) => ({
        ...claim,
        amount: euros(claim.amount),
        refunded: euros(claim.refunded),
        remaining: euros(claim.remaining),
        late: euros(claim.late),
        movement: movement && {
          ...movement,
          actorId: movement.targetActorId,
          amount: { amount: movement.amount, currency: movement.currency },
        },
        commitment: commitment?.totalAmount
          ? {
              ...commitment,
              totalAmount: { amount: commitment.totalAmount, currency: commitment.currency },
            }
          : null,
        plan: claim.plan.map(({ dueOn, amount }) => ({ dueOn, amount: euros(amount) })),
        nextDue: nextDue && { dueOn: nextDue.dueOn, amount: euros(nextDue.amount) },
      })),
      total: euros(recoveries.owedInAll(claims)),
    }
  },
})
