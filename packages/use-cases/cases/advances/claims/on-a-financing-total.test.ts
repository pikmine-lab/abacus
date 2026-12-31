import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A friend owes half of a purchase paid in instalments, on its total: they pay
// it back at their own rhythm, and no instalment carries a claim of its own.
useCase('advances.claim.on-a-financing-total', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await act.createFinancing({
    label: 'Canapé',
    creditor: 'Meubles Martin',
    account: 'Compte courant',
    total: eur('180.00'),
    instalments: 3,
    firstDueOn: '2026-07-05',
    shares: [{ debtor: 'Alex', amount: eur('90.00'), onTotal: true }],
  })
  const claim = { debtor: 'Alex', financing: 'Canapé' }
  assert.deepEqual(await act.readOpenFinancingClaims(), [{ ...claim, remaining: eur('90.00') }])

  await act.refundShare({ ...claim, amount: eur('40.00'), on: '2026-06-10' })
  assert.deepEqual(await act.readOpenFinancingClaims(), [{ ...claim, remaining: eur('50.00') }])
  assert.deepEqual(await act.readOpenClaims(), [])
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('1040.00'))
})
