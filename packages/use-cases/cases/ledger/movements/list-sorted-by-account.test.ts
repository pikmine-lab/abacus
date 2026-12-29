import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// By the account the money moved on, A to Z unless asked otherwise. A transfer
// names no single one: the transfers come last, both ways.
useCase('ledger.movement.list-sorted-by-account', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Livret', opening: eur('1000.00') })
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createAccount({ name: 'Épargne', opening: eur('1000.00') })
  await arrange.declareExpense({
    account: 'Livret',
    amount: eur('30.00'),
    payee: 'Notaire',
    on: '2026-05-04',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('20.00'),
    payee: 'Primeur',
    on: '2026-05-05',
  })
  await arrange.declareTransfer({
    from: 'Compte courant',
    to: 'Livret',
    amount: eur('100.00'),
    on: '2026-05-06',
  })
  await arrange.declareIncome({ account: 'Épargne', amount: eur('5.00'), payer: 'Banque', on: '2026-05-07' })
  await arrange.declareTransfer({ from: 'Livret', to: 'Épargne', amount: eur('40.00'), on: '2026-05-08' })
  await arrange.declareIncome({
    account: 'Compte courant',
    amount: eur('900.00'),
    payer: 'Employeur',
    on: '2026-05-11',
  })
  const counterparties = async (filter: Parameters<typeof act.readMovements>[0]) =>
    (await act.readMovements(filter)).map((m) => m.counterparty)

  assert.deepEqual(await counterparties({ sort: 'account' }), [
    'Employeur',
    'Primeur',
    'Banque',
    'Notaire',
    'Épargne',
    'Livret',
  ])
  assert.deepEqual(await counterparties({ sort: 'account', direction: 'desc' }), [
    'Notaire',
    'Banque',
    'Employeur',
    'Primeur',
    'Épargne',
    'Livret',
  ])
})
