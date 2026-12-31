import type { Trials } from './trials.ts'

export const shareTrials: Trials = {
  'share.remove': ({ share }) => ({ id: share }),
  'share.plan': ({ share }) => ({
    id: share,
    count: 2,
    firstDueOn: '2026-02-10',
    periodUnit: 'week',
    periodCount: 2,
  }),
  'share.drop-plan': ({ share }) => ({ id: share }),
  'share.refund': ({ share }) => ({ id: share, amount: '5', on: '2026-02-01' }),
  'share.close': ({ share }) => ({ id: share }),
  'refund.unlink': ({ refund }) => ({ movementId: refund }),
}
