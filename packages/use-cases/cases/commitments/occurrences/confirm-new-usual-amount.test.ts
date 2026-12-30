import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

useCase('commitments.occurrence.confirm-new-usual-amount', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createSubscription({
    label: 'Électricité',
    payee: 'Lumen',
    account: 'Compte courant',
    amount: eur('40.00'),
    firstDueOn: '2026-05-05',
  })
  await act.confirmOccurrence('Électricité', { amount: eur('45.00'), usualFromNowOn: true })
  await act.confirmOccurrence('Électricité')
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('910.00'))
  assert.deepEqual((await act.readCommitment('Électricité')).amount, eur('45.00'))
})
