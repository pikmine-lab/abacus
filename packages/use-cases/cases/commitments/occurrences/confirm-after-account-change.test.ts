import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

useCase('commitments.occurrence.confirm-after-account-change', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createAccount({ name: 'Compte joint', opening: eur('500.00') })
  await arrange.createSubscription({
    label: 'Box',
    payee: 'Fibre et Cie',
    account: 'Compte courant',
    amount: eur('30.00'),
    firstDueOn: '2026-05-05',
  })
  await act.changeCommitmentAccount({ commitment: 'Box', account: 'Compte joint', on: '2026-06-01' })
  // The occurrence of 5 May left the old account, that of 5 June the new one.
  await act.confirmOccurrence('Box')
  await act.confirmOccurrence('Box')
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('970.00'))
  assert.deepEqual(await act.readAccountBalance('Compte joint'), eur('470.00'))
  assert.equal((await act.readCommitment('Box')).account, 'Compte joint')
})
