import type { Trials } from './trials.ts'

export const claimTrials: Trials = {
  // It takes nothing, so nothing of someone else can be named: what is not theirs is never in the answer.
  'claims.open': () => ({}),
}
