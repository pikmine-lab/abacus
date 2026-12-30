import type { Trials } from './trials.ts'

export const occurrenceTrials: Trials = {
  // A plan is the kind that takes every field but the line of a financing.
  'occurrence.confirm': ({ plan }) => ({ id: plan, dueOn: '2026-02-01', quantity: '1.5' }),
  'occurrence.skip': ({ commitment }) => ({ id: commitment, dueOn: '2026-02-01' }),
  'financing.revise-schedule': ({ financing, installment }) => ({
    id: financing,
    installments: [{ id: installment, dueOn: '2026-02-15', amount: '25' }],
  }),
}
