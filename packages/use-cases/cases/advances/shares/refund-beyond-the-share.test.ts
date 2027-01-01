import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A share takes back what it is worth and no more, what already came back
// included. The refusal writes no income.
useCase('advances.share.refund-beyond-the-share', async ({ arrange, act }) => {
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
  const pay = (amount: string) =>
    act.declareClaimPayment({
      account: 'Compte courant',
      amount: eur(amount),
      payer: 'Alex',
      on: '2026-06-10',
      claim: share,
    })

  assert.equal(await pay('15.00'), 'refund_above_share')
  assert.deepEqual(await act.readOpenClaims(), [{ ...share, remaining: eur('10.00') }])
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('930.00'))

  assert.equal(await pay('10.00'), null)
  assert.deepEqual(await act.readOpenClaims(), [])
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('940.00'))
})
