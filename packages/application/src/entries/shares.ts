import type { Entry } from '../entry.ts'
import { unlinkRefund } from '../gestures/refund.unlink.ts'
import { closeShare } from '../gestures/share.close.ts'
import { dropSharePlan } from '../gestures/share.drop-plan.ts'
import { planShare } from '../gestures/share.plan.ts'
import { refundShare } from '../gestures/share.refund.ts'
import { removeShare } from '../gestures/share.remove.ts'

export { closeShare, dropSharePlan, planShare, refundShare, removeShare, unlinkRefund }

/**
 * The gestures on what others owe and on what came back. Each is exported from here,
 * which puts it within reach of the interfaces, and listed below, which puts it
 * under the checks that go through every entry.
 */
export const shareEntries: readonly Entry[] = [
  removeShare,
  planShare,
  dropSharePlan,
  refundShare,
  closeShare,
  unlinkRefund,
]
