import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A plan of more payments than one can hold is refused, and the plan the debtor
// gave before stands until one that can be takes its place.
useCase('advances.claim.impossible-plan', async ({ arrange, act }) => {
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
  await arrange.planShare({ ...share, count: 2, firstDueOn: '2026-07-01' })
  const propose = (count: number) => act.proposeSharePlan({ ...share, count, firstDueOn: '2026-08-01' })

  assert.equal(await propose(1601), 'schedule_too_long')
  assert.deepEqual(await act.readOpenClaims(), [
    { ...share, remaining: eur('30.00'), nextDue: { on: '2026-07-01', amount: eur('15.00') } },
  ])

  assert.equal(await propose(3), null)
  assert.deepEqual(await act.readOpenClaims(), [
    { ...share, remaining: eur('30.00'), nextDue: { on: '2026-08-01', amount: eur('10.00') } },
  ])
})
