import * as commitments from '@abacus/commitments'
import * as ledger from '@abacus/ledger'
import { type CalendarDate, decimalText } from '@abacus/platform'
import { db, type Executor } from '../src/db/client.ts'
import {
  type CommitmentShareInput,
  occurrenceShares,
  setCommitmentSharesIn,
} from '../src/services/advances.ts'
import { advancesOn } from '../src/services/commitmentAdvances.ts'
import { commitmentLinksOf, linkCommitment } from '../src/services/commitmentLinks.ts'
import { currentDayOf } from '../src/services/day.ts'
import { NO_RATES } from '../src/services/fx.ts'
import { linkMovement } from '../src/services/movementLinks.ts'

/**
 * The commitments the tests of core declare, confirm and end before they read
 * what core still ties to them: who owes a part of them, what was received for
 * them, their activity. All are in euros, with amounts as numbers. No rule is
 * written or proven here: a rule of a commitment is tested in its module, a rule
 * of a whole gesture at its entry.
 */

/** What core ties to a commitment, next to what its module keeps. */
interface Ties {
  activityId?: string | undefined
  /** Owed on each occurrence, unless it is said to be on the total. */
  refundShares?: { debtorActorId: string; amount: number; perOccurrence?: boolean }[] | undefined
}

type NewSubscription = Omit<commitments.SubscriptionInput, 'amount' | 'firstDueOn'> &
  Ties & { amount: number; firstDueOn: string }

type NewFinancing = Omit<commitments.FinancingInput, 'totalAmount' | 'installments' | 'firstDueOn'> &
  Ties & { totalAmount: number; firstDueOn: string }

type NewPlan = Omit<commitments.PlanInput, 'amount' | 'firstDueOn'> & {
  assetId: string
  amount: number
  firstDueOn: string
}

async function tie(tx: Executor, userId: string, commitment: commitments.Commitment, ties: Ties) {
  await linkCommitment(tx, userId, commitment.id, { activityId: ties.activityId })
  const shares = ties.refundShares?.map((share): CommitmentShareInput => ({ perOccurrence: true, ...share }))
  await setCommitmentSharesIn(tx, userId, commitment, shares)
  return commitment
}

export async function createSubscription(userId: string, input: NewSubscription) {
  const { activityId, refundShares, amount, firstDueOn, ...terms } = input
  const said = { ...terms, amount: decimalText(amount), firstDueOn: firstDueOn as CalendarDate }
  const today = await currentDayOf(userId)
  return await db().begin(async (tx) => {
    const subscription = await commitments.createSubscription(tx, userId, said, today, NO_RATES)
    return await tie(tx, userId, subscription, { activityId, refundShares })
  })
}

export async function createFinancing(userId: string, input: NewFinancing) {
  const { activityId, refundShares, totalAmount, firstDueOn, ...terms } = input
  const said = { ...terms, totalAmount: decimalText(totalAmount), firstDueOn: firstDueOn as CalendarDate }
  const today = await currentDayOf(userId)
  return await db().begin(async (tx) => {
    const financing = await commitments.createFinancing(tx, userId, said, today, NO_RATES)
    return await tie(tx, userId, financing, { activityId, refundShares })
  })
}

export async function createPlan(userId: string, input: NewPlan) {
  const { assetId, amount, firstDueOn, ...terms } = input
  const said = { ...terms, amount: decimalText(amount), firstDueOn: firstDueOn as CalendarDate }
  const today = await currentDayOf(userId)
  return await db().begin(async (tx) => {
    const plan = await commitments.createPlan(tx, userId, said, today)
    await linkCommitment(tx, userId, plan.id, { assetId })
    return plan
  })
}

/** The movement that paid the next occurrence of a subscription or a financing, on the day it was due. */
export async function confirmOccurrence(userId: string, id: string) {
  const today = await currentDayOf(userId)
  return await db().begin(async (tx) => {
    const occurrence = await commitments.occurrenceToConfirm(tx, userId, id, {}, today)
    const { activityId = null } = (await commitmentLinksOf(tx, userId, [id])).get(id) ?? {}
    const movement = await ledger.declareMovement(tx, userId, occurrence.movement, NO_RATES)
    await linkMovement(tx, userId, movement, {
      activityId,
      commitmentId: id,
      refundShares: await occurrenceShares(tx, id, movement),
    })
    await commitments.recordOccurrence(tx, userId, occurrence, movement, {}, today)
    return movement
  })
}

export async function moveAccount(userId: string, id: string, accountId: string) {
  const today = await currentDayOf(userId)
  return await db().begin((tx) => commitments.moveAccount(tx, userId, id, accountId, today, today))
}

export async function cancelCommitment(userId: string, id: string, on: string) {
  const today = await currentDayOf(userId)
  return await db().begin((tx) => commitments.cancelCommitment(tx, userId, id, on as CalendarDate, today))
}

/** What others pay of one commitment, as it stands on the day of the person. */
export async function advancesOf(userId: string, id: string) {
  const on = await currentDayOf(userId)
  const listed = await commitments.listWithProgress(db(), userId, { on, activeOnly: false })
  return (await advancesOn(db(), userId, listed, on)).byId.get(id)!
}
