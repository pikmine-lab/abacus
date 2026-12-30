import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

useCase('commitments.occurrence.confirm-in-dollars', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createSubscription({
    label: 'Hébergement',
    payee: 'Cloud Nine',
    account: 'Compte courant',
    amount: { amount: '30.00', currency: 'USD' },
    firstDueOn: '2026-05-05',
  })
  // At the rate of the day: 30 USD at 0.86.
  await act.confirmOccurrence('Hébergement')
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('974.20'))
  // With the euros the bank statement shows.
  await act.confirmOccurrence('Hébergement', { euros: eur('27.00') })
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('947.20'))
})
