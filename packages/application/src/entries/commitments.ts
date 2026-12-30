import type { Entry } from '../entry.ts'
import { cancelCommitment } from '../gestures/commitment.cancel.ts'
import { changeCommitmentAccount } from '../gestures/commitment.change-account.ts'
import { changeCommitmentPrice } from '../gestures/commitment.change-price.ts'
import { editCommitment } from '../gestures/commitment.edit.ts'
import { createFinancing } from '../gestures/financing.create.ts'
import { createInvestmentPlan } from '../gestures/investment-plan.create.ts'
import { createSubscription } from '../gestures/subscription.create.ts'
import { judgeSubscription } from '../gestures/subscription.judge.ts'

export {
  cancelCommitment,
  changeCommitmentAccount,
  changeCommitmentPrice,
  createFinancing,
  createInvestmentPlan,
  createSubscription,
  editCommitment,
  judgeSubscription,
}

/**
 * The gestures that declare and correct a commitment. Each is exported from here,
 * which puts it within reach of the interfaces, and listed below, which puts it
 * under the checks that go through every entry.
 */
export const commitmentEntries: readonly Entry[] = [
  createSubscription,
  createFinancing,
  createInvestmentPlan,
  editCommitment,
  judgeSubscription,
  changeCommitmentAccount,
  changeCommitmentPrice,
  cancelCommitment,
]
