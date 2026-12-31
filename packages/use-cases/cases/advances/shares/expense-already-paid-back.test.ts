import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// The money came in first, as a plain income: tied to the expense it pays back,
// it creates the share of whoever sent it, already settled.
useCase('advances.share.expense-already-paid-back', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  const refund = { counterparty: 'Alex', on: '2026-06-02' }
  const expense = { counterparty: 'Le Zinc', on: '2026-06-03' }
  await arrange.declareIncome({
    account: 'Compte courant',
    amount: eur('30.00'),
    payer: refund.counterparty,
    on: refund.on,
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('90.00'),
    payee: expense.counterparty,
    on: expense.on,
  })
  assert.deepEqual(await act.readFlows({ kind: 'income', by: 'actor', month: '2026-06' }), [
    { label: 'Alex', amount: eur('30.00') },
  ])

  await act.linkRefund({ refund, refunds: expense })
  assert.deepEqual(await act.readFlows({ kind: 'income', by: 'actor', month: '2026-06' }), [])
  assert.deepEqual(await act.readNetSpent({ payee: 'Le Zinc', month: '2026-06' }), eur('60.00'))
  assert.deepEqual(await act.readListedReturns(expense), { refunded: eur('30.00') })
  assert.deepEqual(await act.readOpenClaims(), [])
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('940.00'))
})
