import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Everyone paid their share at the table: the expense and what came back are
// declared in one go, each refund an income of that same day.
useCase('advances.share.refunded-on-the-spot', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await act.declareSharedExpense({
    account: 'Compte courant',
    amount: eur('90.00'),
    payee: 'Le Zinc',
    on: '2026-06-03',
    shares: [
      { debtor: 'Alex', amount: eur('30.00') },
      { debtor: 'Sam', amount: eur('20.00') },
    ],
    refundedNow: true,
  })
  assert.deepEqual(await act.readOpenClaims(), [])
  assert.deepEqual(await act.readMovements({ advances: 'refunds', sort: 'amount', direction: 'desc' }), [
    { on: '2026-06-03', counterparty: 'Alex', amount: eur('30.00') },
    { on: '2026-06-03', counterparty: 'Sam', amount: eur('20.00') },
  ])
  assert.deepEqual(await act.readNetSpent({ payee: 'Le Zinc', month: '2026-06' }), eur('40.00'))
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('960.00'))
})
