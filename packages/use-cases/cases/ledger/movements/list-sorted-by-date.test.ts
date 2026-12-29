import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Newest first unless asked otherwise, by the day it happened and not the day it was
// declared; the last declared of a same day comes first, both ways.
useCase('ledger.movement.list-sorted-by-date', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('30.00'),
    payee: 'Garage',
    on: '2026-05-07',
  })
  // Forgotten, and declared after a more recent one.
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('20.00'),
    payee: 'Primeur',
    on: '2026-03-04',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('12.00'),
    payee: 'Boulangerie',
    on: '2026-05-07',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('45.00'),
    payee: 'Coiffeur',
    on: '2026-04-10',
  })
  const counterparties = async (filter: Parameters<typeof act.readMovements>[0]) =>
    (await act.readMovements(filter)).map((m) => m.counterparty)

  const newestFirst = ['Boulangerie', 'Garage', 'Coiffeur', 'Primeur']
  assert.deepEqual(await counterparties({}), newestFirst)
  assert.deepEqual(await counterparties({ sort: 'date' }), newestFirst)
  assert.deepEqual(await counterparties({ sort: 'date', direction: 'asc' }), [
    'Primeur',
    'Coiffeur',
    'Boulangerie',
    'Garage',
  ])
})
