import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

useCase('commitments.occurrence.confirm-on-deferred-card', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createCard({
    name: 'Carte bleue',
    account: 'Compte courant',
    expiry: '2028-08',
    debit: 'deferred',
    cutOffDay: 25,
    debitDay: 31,
  })
  await arrange.createSubscription({
    label: 'Box',
    payee: 'Fibre et Cie',
    account: 'Compte courant',
    amount: eur('30.00'),
    firstDueOn: '2026-06-05',
    card: 'Carte bleue',
  })
  await act.confirmOccurrence('Box')
  // A purchase on the card: the account is only debited with the statement.
  assert.deepEqual(await act.readCardStatements('Carte bleue'), [
    { cutOff: '2026-06-25', amount: eur('30.00') },
  ])
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('1000.00'))
})
