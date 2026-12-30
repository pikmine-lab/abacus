import type { Trials } from './trials.ts'

export const movementTrials: Trials = {
  'movement.declare': ({ account, actor, category }) => ({
    happenedOn: '2026-01-12',
    amount: '5',
    sourceAccountId: account,
    targetActor: { id: actor },
    categoryId: category,
  }),
  'movement.correct': ({ movement, otherActor }) => ({ id: movement, targetActor: { id: otherActor } }),
  'movement.delete': ({ movement }) => ({ id: movement }),
}
