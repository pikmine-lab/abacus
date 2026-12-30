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
  'balance-check.record': ({ account }) => ({ accountId: account, declaredBalance: '100' }),
  'balance-check.correct': ({ check }) => ({ id: check, declaredBalance: '90' }),
  'balance-check.delete': ({ check }) => ({ id: check }),
  'check-gap.settle': ({ check, actor }) => ({ checkId: check, actor: { id: actor } }),
  'balance-checks': ({ account }) => ({ accountId: account }),
  // An id of someone else selects nothing here, as one that does not exist: nothing refuses it.
  movements: () => ({ totals: true }),
}
