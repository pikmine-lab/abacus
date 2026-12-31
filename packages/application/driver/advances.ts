import assert from 'node:assert/strict'
import { closeShare, openClaims, removeShare, setShareSchedule } from '@abacus/core/services/advances'
import { refundShare } from '@abacus/core/services/movements'
import { eur, type Steps } from '@abacus/use-case-language'
import {
  contextFor,
  correctMovement,
  listActors,
  planShare,
  refundShare as refundShareEntry,
} from '../src/index.ts'
import { type PreparationContext, refusalOf } from './context.ts'
import { movementOf } from './ledger.ts'

type ShareRef = Parameters<Steps['removeShare']>[0]
type Claim = Awaited<ReturnType<typeof openClaims>>[number]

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
    const [claims, { actors }] = await Promise.all([
      openClaims(user.id),
      listActors(await contextFor(user.id), {}),
    ])
    const name = new Map(actors.map((a) => [a.id, a.name]))
    return claims.map((claim) => ({ claim, name, debtor: name.get(claim.share.debtorActorId) ?? '?' }))
  }

  /** What is left of a claim, and what its plan says of it. */
  const leftOf = ({ remaining, nextDueOn, nextDueAmount, lateAmount }: Claim) => ({
    remaining: eur(remaining.toFixed(2)),
    ...(!nextDueOn || nextDueAmount === null
      ? {}
      : lateAmount > 0
        ? { late: { since: nextDueOn, amount: eur(lateAmount.toFixed(2)) } }
        : { nextDue: { on: nextDueOn, amount: eur(nextDueAmount.toFixed(2)) } }),
  })

  async function financingClaimId(financing: string, debtor: string): Promise<string> {
    const found = (await awaited()).find(
      (a) => a.claim.commitment?.label === financing && a.debtor === debtor,
    )
    if (!found) throw new Error(`${debtor} owes nothing on the total of "${financing}"`)
    return found.claim.share.id
  }

  return {
    async refundShare({ amount, on, ...share }) {
      const id =
        'financing' in share ? await financingClaimId(share.financing, share.debtor) : await shareId(share)
      await refundShare(user.id, id, { amount: Number(amount.amount), on })
    },
    async refundShareTwice({ amount, on, ...share }) {
      const id = await shareId(share)
      const context = await contextFor(user.id)
      const pay = () =>
        refusalOf(async () => {
          await refundShareEntry(context, { id, amount: amount.amount, on })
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
      await removeShare(user.id, await shareId(share))
    },
    async planShare({ count, firstDueOn, plan, ...share }) {
      const lines = plan?.map((line) => ({ dueOn: line.dueOn, amount: Number(line.amount.amount) }))
      await setShareSchedule(user.id, await shareId(share), lines ? { lines } : { count, firstDueOn })
    },
    async proposeSharePlan({ count, firstDueOn, ...share }) {
      const id = await shareId(share)
      return refusalOf(async () => {
        await planShare(await contextFor(user.id), { id, count, firstDueOn })
      })
    },
    async dropSharePlan(share) {
      await setShareSchedule(user.id, await shareId(share), null)
    },
    async writeOffShare(share) {
      await closeShare(user.id, await shareId(share))
    },
    async readOpenClaims() {
      return (await awaited()).flatMap(({ claim, debtor, name }) => {
        const { movement } = claim
        if (!movement) return []
        const expense = {
          counterparty: name.get(movement.targetActorId ?? '') ?? '?',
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
