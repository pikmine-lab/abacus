import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// The account turns out to have been closed before the day of its check, so
// nothing is declared on it that day any more: neither the adjustment, nor the
// actor it would have been attributed to, whom nobody knows yet.
useCase('ledger.check-gap.refused-settlement-creates-nobody', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.recordBalanceCheck({ account: 'Compte courant', balance: eur('950.00'), on: '2026-06-12' })
  await arrange.closeAccount('Compte courant', '2026-06-10')

  await assert.rejects(
    act.settleCheckGap({ account: 'Compte courant', on: '2026-06-12', actor: 'Dépenses oubliées' }),
  )
  assert.deepEqual(await act.readActors(), [])
  assert.deepEqual(await act.readBalanceChecks('Compte courant'), [
    {
      on: '2026-06-12',
      declared: eur('950.00'),
      computed: eur('1000.00'),
      gap: eur('-50.00'),
      settled: false,
    },
  ])
})
