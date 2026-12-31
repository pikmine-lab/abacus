import assert from 'node:assert/strict'
import { eur, type Steps } from '@abacus/use-case-language'
import { type McpContext, refusalOf } from './context.ts'
import { claimIdOf, movementOf } from './ledger.ts'

type ShareRef = Parameters<Steps['removeShare']>[0]

/** A claim as the outstanding advances list it. */
interface Outstanding {
  claimId: string
  debtor: string
  remaining: number
  account: string
  /** An expense, or a financing claimed on its total. */
  advancedOn: { paidTo?: string; date?: string; financing?: string }
  nextDueOn?: string
  nextDueAmount?: number
  late?: number
}

const money = (value: number) => eur(value.toFixed(2))

/** What is left of a claim, and what its plan says of it. */
const leftOf = ({ remaining, nextDueOn, nextDueAmount, late }: Outstanding) => ({
  remaining: money(remaining),
  ...(!nextDueOn || nextDueAmount === undefined
    ? {}
    : late
      ? { late: { since: nextDueOn, amount: money(late) } }
      : { nextDue: { on: nextDueOn, amount: money(nextDueAmount) } }),
})

export function advancesSteps(ctx: McpContext): Partial<Steps> {
  const { call, batch } = ctx

  const claimId = (share: ShareRef) => claimIdOf(ctx, share)
  const outstanding = () => call<Outstanding[]>('list_outstanding_advances', {})

  return {
    async refundShare({ amount, on, ...share }) {
      // The way the tools say a refund arrived: an income from the debtor, on
      // the account the claim names, paying that claim.
      const id = 'financing' in share ? undefined : await claimId(share)
      const claim = (await outstanding()).find((c) =>
        'financing' in share
          ? c.advancedOn.financing === share.financing && c.debtor === share.debtor
          : c.claimId === id,
      )
      if (!claim) throw new Error(`the claim of ${share.debtor} is not awaited`)
      await batch('declare_movements', {
        movements: [
          {
            type: 'income',
            date: on,
            amount: Number(amount.amount),
            account: claim.account,
            actor: share.debtor,
            claimId: claim.claimId,
          },
        ],
      })
    },
    async refundShareTwice({ amount, on, ...share }) {
      const id = await claimId(share)
      const claim = (await outstanding()).find((c) => c.claimId === id)
      if (!claim) throw new Error(`the claim of ${share.debtor} is not awaited`)
      const pay = () =>
        refusalOf(
          batch('declare_movements', {
            movements: [
              {
                type: 'income',
                date: on,
                amount: Number(amount.amount),
                account: claim.account,
                actor: share.debtor,
                claimId: id,
              },
            ],
          }),
        )
      // Declared as any income, it is refused for what the claim still owes, not as already paid back.
      assert.deepEqual([await pay(), await pay()], [null, 'refund_above_share'])
    },
    async correctShare({ expense, debtor, amount }) {
      // The tool takes every share of the expense, restated whole.
      const { id, claims = [] } = await movementOf(ctx, expense)
      return refusalOf(
        call('fix_movement', {
          movement: id,
          action: 'correct',
          expectedRefunds: claims.map((c) => ({
            from: c.debtor,
            amount: c.debtor === debtor ? Number(amount.amount) : c.owed,
          })),
        }),
      )
    },
    async removeShare(share) {
      await call('manage_claims', { claimId: await claimId(share), action: 'remove' })
    },
    async planShare({ count, firstDueOn, plan, ...share }) {
      const lines = plan?.map((line) => ({ dueOn: line.dueOn, amount: Number(line.amount.amount) }))
      await call('manage_claims', {
        claimId: await claimId(share),
        action: 'plan',
        ...(lines ? { lines } : { count, firstDueOn }),
      })
    },
    async proposeSharePlan({ count, firstDueOn, ...share }) {
      const claim = await claimId(share)
      return refusalOf(call('manage_claims', { claimId: claim, action: 'plan', count, firstDueOn }))
    },
    async dropSharePlan(share) {
      await call('manage_claims', { claimId: await claimId(share), action: 'drop_plan' })
    },
    async writeOffShare(share) {
      await call('close_advance', { claimId: await claimId(share) })
    },
    async readOpenClaims() {
      return (await outstanding())
        .filter((c) => c.advancedOn.financing === undefined)
        .map((c) => ({
          debtor: c.debtor,
          expense: { counterparty: c.advancedOn.paidTo ?? '?', on: c.advancedOn.date ?? '?' },
          ...leftOf(c),
        }))
    },
    async readOpenFinancingClaims() {
      return (await outstanding()).flatMap((c) =>
        c.advancedOn.financing === undefined
          ? []
          : [{ debtor: c.debtor, financing: c.advancedOn.financing, ...leftOf(c) }],
      )
    },
  }
}
