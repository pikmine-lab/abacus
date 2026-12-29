import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// The biggest first unless asked otherwise, whatever its kind; at the same amount
// the most recent comes first, both ways.
useCase('ledger.movement.list-sorted-by-amount', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createAccount({ name: 'Livret', opening: eur('1000.00') })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('20.00'),
    payee: 'Primeur',
    on: '2026-05-04',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('9.00'),
    payee: 'Boulangerie',
    on: '2026-05-05',
  })
  await arrange.declareIncome({
    account: 'Compte courant',
    amount: eur('900.00'),
    payer: 'Employeur',
    on: '2026-05-06',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('20.00'),
    payee: 'Garage',
    on: '2026-05-07',
  })
  await arrange.declareTransfer({
    from: 'Compte courant',
    to: 'Livret',
    amount: eur('100.00'),
    on: '2026-05-08',
  })
  const counterparties = async (filter: Parameters<typeof act.readMovements>[0]) =>
    (await act.readMovements(filter)).map((m) => m.counterparty)

  assert.deepEqual(await counterparties({ sort: 'amount' }), [
    'Employeur',
    'Livret',
    'Garage',
    'Primeur',
    'Boulangerie',
  ])
  assert.deepEqual(await counterparties({ sort: 'amount', direction: 'asc' }), [
    'Boulangerie',
    'Garage',
    'Primeur',
    'Livret',
    'Employeur',
  ])
})
