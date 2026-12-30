import type { Trials } from './trials.ts'

export const commitmentReadTrials: Trials = {
  commitments: () => ({}),
  'commitment.names': () => ({}),
  'financing.schedule': ({ financing }) => ({ id: financing }),
}
