import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Two of three payments are past their day. What comes back covers the plan
// from its first line on: half of one, then the rest, and only then does the
// next payment stand alone.
useCase('advances.claim.late-plan', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  const expense = { counterparty: 'Le Zinc', on: '2026-04-03' }
  await arrange.declareSharedExpense({
    account: 'Compte courant',
    amount: eur('90.00'),
    payee: expense.counterparty,
    on: expense.on,
    shares: [{ debtor: 'Alex', amount: eur('30.00') }],
  })
  const share = { expense, debtor: 'Alex' }
  await arrange.planShare({ ...share, count: 3, firstDueOn: '2026-05-01' })
  assert.deepEqual(await act.readOpenClaims(), [
    { ...share, remaining: eur('30.00'), late: { since: '2026-05-01', amount: eur('20.00') } },
  ])

  await act.refundShare({ ...share, amount: eur('15.00'), on: '2026-06-10' })
  assert.deepEqual(await act.readOpenClaims(), [
    { ...share, remaining: eur('15.00'), late: { since: '2026-06-01', amount: eur('5.00') } },
  ])

  await act.refundShare({ ...share, amount: eur('5.00'), on: '2026-06-12' })
  assert.deepEqual(await act.readOpenClaims(), [
    { ...share, remaining: eur('10.00'), nextDue: { on: '2026-07-01', amount: eur('10.00') } },
  ])
})
