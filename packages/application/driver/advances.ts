import assert from 'node:assert/strict'
import { eur, type Steps } from '@abacus/use-case-language'
import {
  closeShare,
  contextFor,
  correctMovement,
  dropSharePlan,
  listActors,
  openClaims,
  planShare,
  refundShare,
  removeShare,
} from '../src/index.ts'
import { type PreparationContext, refusalOf } from './context.ts'
import { movementOf } from './ledger.ts'

type ShareRef = Parameters<Steps['removeShare']>[0]
type Claim = Awaited<ReturnType<typeof openClaims>>['claims'][number]

export function advancesSteps({ user }: PreparationContext): Partial<Steps> {
  /** The share that person owes on that expense. */
  async function shareId({ expense, debtor }: ShareRef): Promise<string> {
    const { shares } = await movementOf(user.id, expense)
    const actor = (await listActors(await contextFor(user.id), {})).actors.find((a) => a.name === debtor)
    const share = shares.find((s) => s.debtorActorId === actor?.id)
    if (!share) throw new Error(`${debtor} owes nothing on "${expense.counterparty}" of ${expense.on}`)
    return share.id
  }

  /** The claims still awaited, each with who owes it, by name. */
  async function awaited() {
    const context = await contextFor(user.id)
    const [{ claims }, { actors }] = await Promise.all([openClaims(context, {}), listActors(context, {})])
    const name = new Map(actors.map((a) => [a.id, a.name]))
    return claims.map((claim) => ({ claim, name, debtor: name.get(claim.debtorActorId) ?? '?' }))
  }

  /** What is left of a claim, and what its plan says of it. */
  const leftOf = ({ remaining, nextDue, late }: Claim) => ({
    remaining: eur(remaining.amount),
    ...(!nextDue
      ? {}
      : Number(late.amount) > 0
        ? { late: { since: nextDue.dueOn, amount: eur(late.amount) } }
        : { nextDue: { on: nextDue.dueOn, amount: eur(nextDue.amount.amount) } }),
  })

  async function financingClaimId(financing: string, debtor: string): Promise<string> {
    const found = (await awaited()).find(
      (a) => a.claim.commitment?.label === financing && a.debtor === debtor,
    )
    if (!found) throw new Error(`${debtor} owes nothing on the total of "${financing}"`)
    return found.claim.id
  }

  return {
    async refundShare({ amount, on, ...share }) {
      const id =
        'financing' in share ? await financingClaimId(share.financing, share.debtor) : await shareId(share)
      await refundShare(await contextFor(user.id), { id, amount: amount.amount, on })
    },
    async refundShareTwice({ amount, on, ...share }) {
      const id = await shareId(share)
      const context = await contextFor(user.id)
      const pay = () =>
        refusalOf(async () => {
          await refundShare(context, { id, amount: amount.amount, on })
        })
      assert.deepEqual([await pay(), await pay()], [null, 'advance_settled'])
    },
    async correctShare({ expense, debtor, amount }) {
      const { id, shares } = await movementOf(user.id, expense)
      const corrected = await shareId({ expense, debtor })
      return refusalOf(async () => {
        await correctMovement(await contextFor(user.id), {
          id,
          refundShares: shares.map((s) => ({
            debtor: { id: s.debtorActorId },
            amount: s.id === corrected ? amount.amount : s.amount.amount,
          })),
        })
      })
    },
    async removeShare(share) {
      await removeShare(await contextFor(user.id), { id: await shareId(share) })
    },
    async planShare({ count, firstDueOn, plan, ...share }) {
      const lines = plan?.map((line) => ({ dueOn: line.dueOn, amount: line.amount.amount }))
      const id = await shareId(share)
      await planShare(await contextFor(user.id), lines ? { id, lines } : { id, count, firstDueOn })
    },
    async proposeSharePlan({ count, firstDueOn, ...share }) {
      const id = await shareId(share)
      return refusalOf(async () => {
        await planShare(await contextFor(user.id), { id, count, firstDueOn })
      })
    },
    async dropSharePlan(share) {
      await dropSharePlan(await contextFor(user.id), { id: await shareId(share) })
    },
    async writeOffShare(share) {
      await closeShare(await contextFor(user.id), { id: await shareId(share) })
    },
    async readOpenClaims() {
      return (await awaited()).flatMap(({ claim, debtor, name }) => {
        const { movement } = claim
        if (!movement) return []
        const expense = {
          counterparty: name.get(movement.actorId ?? '') ?? '?',
          on: movement.purchasedOn ?? movement.happenedOn,
        }
        return [{ debtor, expense, ...leftOf(claim) }]
      })
    },
    async readOpenFinancingClaims() {
      return (await awaited()).flatMap(({ claim, debtor }) =>
        claim.commitment ? [{ debtor, financing: claim.commitment.label, ...leftOf(claim) }] : [],
      )
    },
  }
}
