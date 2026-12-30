import type { Trials } from './trials.ts'

const monthly = { label: 'Lessons', amount: '5', periodUnit: 'month', firstDueOn: '2026-02-10' }

export const commitmentTrials: Trials = {
  'subscription.create': ({ account, actor, category, activity }) => ({
    ...monthly,
    actor: { id: actor },
    accountId: account,
    categoryId: category,
    activityId: activity,
  }),
  'financing.create': ({ account, actor, category, activity }) => ({
    label: 'Mixer',
    actor: { id: actor },
    accountId: account,
    installmentsTotal: 2,
    totalAmount: '50',
    firstDueOn: '2026-02-10',
    categoryId: category,
    activityId: activity,
  }),
  'investment-plan.create': ({ account, investment, asset, activity }) => ({
    ...monthly,
    accountId: account,
    targetAccountId: investment,
    asset: { id: asset },
    activityId: activity,
  }),
  'commitment.edit': ({ commitment, otherActor }) => ({ id: commitment, actor: { id: otherActor } }),
  'subscription.judge': ({ commitment }) => ({ id: commitment, judgment: 'reducible' }),
  'commitment.change-account': ({ commitment, investment }) => ({ id: commitment, accountId: investment }),
  'commitment.change-price': ({ commitment }) => ({ id: commitment, amount: '35' }),
  'commitment.cancel': ({ commitment }) => ({ id: commitment }),
}
