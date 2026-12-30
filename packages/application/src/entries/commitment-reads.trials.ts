import type { Trials } from './trials.ts'

export const commitmentReadTrials: Trials = {
  commitments: () => ({}),
  'financing.schedule': ({ financing }) => ({ id: financing }),
}
