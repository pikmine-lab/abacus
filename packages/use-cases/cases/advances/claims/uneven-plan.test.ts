import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A promise is not always even: each payment has its own day and its own
// amount, and what comes back moves on to the next one.
useCase('advances.claim.uneven-plan', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  const expense = { counterparty: 'Le Zinc', on: '2026-06-03' }
  await arrange.declareSharedExpense({
    account: 'Compte courant',
    amount: eur('90.00'),
    payee: expense.counterparty,
    on: expense.on,
    shares: [{ debtor: 'Alex', amount: eur('30.00') }],
  })
  const share = { expense, debtor: 'Alex' }
  await act.planShare({
    ...share,
    count: 2,
    firstDueOn: '2026-06-25',
    plan: [
      { dueOn: '2026-06-25', amount: eur('22.00') },
      { dueOn: '2026-08-10', amount: eur('8.00') },
    ],
  })
  assert.deepEqual(await act.readOpenClaims(), [
    { ...share, remaining: eur('30.00'), nextDue: { on: '2026-06-25', amount: eur('22.00') } },
  ])

  await arrange.refundShare({ ...share, amount: eur('22.00'), on: '2026-06-14' })
  assert.deepEqual(await act.readOpenClaims(), [
    { ...share, remaining: eur('8.00'), nextDue: { on: '2026-08-10', amount: eur('8.00') } },
  ])
})
