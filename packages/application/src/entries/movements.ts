import type { Entry } from '../entry.ts'
import { correctBalanceCheck } from '../gestures/balance-check.correct.ts'
import { deleteBalanceCheck } from '../gestures/balance-check.delete.ts'
import { recordBalanceCheck } from '../gestures/balance-check.record.ts'
import { settleCheckGap } from '../gestures/check-gap.settle.ts'
import { correctMovement } from '../gestures/movement.correct.ts'
import { declareMovement } from '../gestures/movement.declare.ts'
import { deleteMovement } from '../gestures/movement.delete.ts'
import { balanceChecks } from '../queries/balance-checks.ts'
import { movements } from '../queries/movements.ts'

export {
  balanceChecks,
  correctBalanceCheck,
  correctMovement,
  declareMovement,
  deleteBalanceCheck,
  deleteMovement,
  movements,
  recordBalanceCheck,
  settleCheckGap,
}

/**
 * The entries on movements and balance checks. Each is exported from here,
 * which puts it within reach of the interfaces, and listed below, which puts it
 * under the checks that go through every entry.
 */
export const movementEntries: readonly Entry[] = [
  declareMovement,
  correctMovement,
  deleteMovement,
  recordBalanceCheck,
  correctBalanceCheck,
  deleteBalanceCheck,
  settleCheckGap,
  balanceChecks,
  movements,
]
