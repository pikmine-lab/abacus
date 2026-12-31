import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Someone who owes on the total of a purchase pays one of its instalments back:
// it is their claim on the total that goes down, never a second share.
useCase('advances.claim.refund-of-an-installment-pays-the-total', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createFinancing({
    label: 'Canapé',
    creditor: 'Meubles Martin',
    account: 'Compte courant',
    total: eur('180.00'),
    instalments: 3,
    firstDueOn: '2026-05-05',
    shares: [{ debtor: 'Alex', amount: eur('90.00'), onTotal: true }],
  })
  await arrange.confirmOccurrence('Canapé')

  await act.declareRefund({
    account: 'Compte courant',
    amount: eur('30.00'),
    debtor: 'Alex',
    on: '2026-06-10',
    refunds: { counterparty: 'Meubles Martin', on: '2026-05-05' },
  })
  assert.deepEqual(await act.readOpenFinancingClaims(), [
    { debtor: 'Alex', financing: 'Canapé', remaining: eur('60.00') },
  ])
  assert.deepEqual(await act.readOpenClaims(), [])
  assert.deepEqual(await act.readNetSpent({ payee: 'Meubles Martin', month: '2026-05' }), eur('30.00'))
})
