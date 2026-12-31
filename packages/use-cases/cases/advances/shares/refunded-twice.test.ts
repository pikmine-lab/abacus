import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Said twice, what came back came back once: the second refund is refused, and
// writes no income.
useCase('advances.share.refunded-twice', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  const expense = { counterparty: 'Le Zinc', on: '2026-06-03' }
  await arrange.declareSharedExpense({
    account: 'Compte courant',
    amount: eur('90.00'),
    payee: expense.counterparty,
    on: expense.on,
    shares: [{ debtor: 'Alex', amount: eur('30.00') }],
  })

  await act.refundShareTwice({ expense, debtor: 'Alex', amount: eur('30.00'), on: '2026-06-15' })
  assert.deepEqual(await act.readOpenClaims(), [])
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('940.00'))
})
