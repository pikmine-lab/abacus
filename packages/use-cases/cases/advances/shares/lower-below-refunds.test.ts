import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// What came back sets the floor of a share: it goes down to it, not below.
useCase('advances.share.lower-below-refunds', async ({ arrange, act }) => {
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
  await arrange.refundShare({ ...share, amount: eur('20.00'), on: '2026-06-08' })

  assert.equal(await act.correctShare({ ...share, amount: eur('15.00') }), 'advance_below_refunds')
  assert.deepEqual(await act.readOpenClaims(), [{ ...share, remaining: eur('10.00') }])

  assert.equal(await act.correctShare({ ...share, amount: eur('25.00') }), null)
  assert.deepEqual(await act.readOpenClaims(), [{ ...share, remaining: eur('5.00') }])
})
