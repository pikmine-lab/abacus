import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

useCase('commitments.subscription.create-on-card', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createCard({
    name: 'Carte bleue',
    account: 'Compte courant',
    expiry: '2028-08',
    debit: 'immediate',
  })
  await act.createSubscription({
    label: 'Box',
    payee: 'Fibre et Cie',
    account: 'Compte courant',
    amount: eur('30.00'),
    firstDueOn: '2026-07-05',
    card: 'Carte bleue',
  })
  assert.deepEqual(await act.readCommitment('Box'), {
    account: 'Compte courant',
    amount: eur('30.00'),
    nextDueOn: '2026-07-05',
    card: 'Carte bleue',
  })
})
