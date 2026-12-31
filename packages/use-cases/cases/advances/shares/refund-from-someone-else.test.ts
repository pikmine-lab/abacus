import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Nobody pays someone else's share: the income is refused, and whoever sent it,
// unknown until then, is not kept. Tied to the expense, the same money pays a
// share of its sender's own.
useCase('advances.share.refund-from-someone-else', async ({ arrange, act }) => {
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
  const fromSam = { account: 'Compte courant', amount: eur('20.00'), on: '2026-06-10' }

  assert.equal(
    await act.declareClaimPayment({ ...fromSam, payer: 'Sam', claim: share }),
    'refund_other_debtor',
  )
  assert.deepEqual((await act.readActors()).map(({ name }) => name).sort(), ['Alex', 'Le Zinc'])
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('910.00'))

  await act.declareRefund({ ...fromSam, debtor: 'Sam', refunds: expense })
  assert.deepEqual(await act.readOpenClaims(), [{ ...share, remaining: eur('30.00') }])
  assert.deepEqual(await act.readNetSpent({ payee: 'Le Zinc', month: '2026-06' }), eur('70.00'))
})
