import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A search is typed from memory: accents and case never count, a word may be a
// fragment, an alias finds its actor, a number reads as the start of an amount, in
// euros or in the currency paid, and every word has to be found.
useCase('ledger.movement.list-search', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createAccount({ name: 'Livret', opening: eur('1000.00') })
  await arrange.createCategory({ name: 'Sorties', group: 'Loisirs' })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('86.40'),
    payee: 'Café Émile',
    on: '2026-05-04',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('12.00'),
    payee: 'Café Émile',
    on: '2026-05-05',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('86.00'),
    payee: 'Garage',
    on: '2026-05-06',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('186.00'),
    payee: 'Notaire',
    on: '2026-05-07',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('87.00'),
    payee: 'Fleuriste',
    on: '2026-05-12',
  })
  await arrange.declareForeignExpense({
    account: 'Compte courant',
    paid: { amount: '86.00', currency: 'USD' },
    debited: eur('79.00'),
    payee: 'Motel',
    on: '2026-05-13',
  })
  await arrange.addAlias({ actor: 'Notaire', alias: 'Étude Lambert' })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('30.00'),
    payee: 'Théâtre',
    on: '2026-05-08',
  })
  await arrange.fileMovement({ movement: { counterparty: 'Théâtre', on: '2026-05-08' }, category: 'Sorties' })
  await arrange.declareTransfer({
    from: 'Compte courant',
    to: 'Livret',
    amount: eur('50.00'),
    on: '2026-05-11',
  })

  // The name, without its accents.
  assert.deepEqual(await act.readMovements({ search: 'cafe emi' }), [
    { on: '2026-05-05', counterparty: 'Café Émile', amount: eur('12.00') },
    { on: '2026-05-04', counterparty: 'Café Émile', amount: eur('86.40') },
  ])
  // Another name of the actor.
  assert.deepEqual(await act.readMovements({ search: 'etude' }), [
    { on: '2026-05-07', counterparty: 'Notaire', amount: eur('186.00') },
  ])
  // An amount: its start, the dollars paid included, then its cents.
  assert.deepEqual(await act.readMovements({ search: '86' }), [
    { on: '2026-05-13', counterparty: 'Motel', amount: eur('79.00') },
    { on: '2026-05-06', counterparty: 'Garage', amount: eur('86.00') },
    { on: '2026-05-04', counterparty: 'Café Émile', amount: eur('86.40') },
  ])
  assert.deepEqual(await act.readMovements({ search: '86,4' }), [
    { on: '2026-05-04', counterparty: 'Café Émile', amount: eur('86.40') },
  ])
  // The words together: the name and the amount.
  assert.deepEqual(await act.readMovements({ search: 'cafe 86' }), [
    { on: '2026-05-04', counterparty: 'Café Émile', amount: eur('86.40') },
  ])
  // The group of its category, and an account.
  assert.deepEqual(await act.readMovements({ search: 'loisir' }), [
    { on: '2026-05-08', counterparty: 'Théâtre', amount: eur('30.00') },
  ])
  assert.deepEqual(await act.readMovements({ search: 'livret' }), [
    { on: '2026-05-11', counterparty: 'Livret', amount: eur('50.00') },
  ])
  // Nothing.
  assert.deepEqual(await act.readMovements({ search: 'plombier' }), [])
})
