import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Everything that moved an account: what it paid, what it received, and the
// transfers that left it as well as those that reached it.
useCase('ledger.movement.list-by-account', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createAccount({ name: 'Livret', opening: eur('1000.00') })
  await arrange.createAccount({ name: 'Compte joint', opening: eur('1000.00') })
  await arrange.declareExpense({
    account: 'Livret',
    amount: eur('30.00'),
    payee: 'Notaire',
    on: '2026-05-04',
  })
  await arrange.declareIncome({ account: 'Livret', amount: eur('8.00'), payer: 'Banque', on: '2026-05-05' })
  await arrange.declareTransfer({
    from: 'Compte courant',
    to: 'Livret',
    amount: eur('100.00'),
    on: '2026-05-06',
  })
  await arrange.declareTransfer({
    from: 'Livret',
    to: 'Compte joint',
    amount: eur('60.00'),
    on: '2026-05-07',
  })
  await arrange.declareTransfer({
    from: 'Compte courant',
    to: 'Compte joint',
    amount: eur('70.00'),
    on: '2026-05-08',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('12.00'),
    payee: 'Boulangerie',
    on: '2026-05-11',
  })

  assert.deepEqual(await act.readMovements({ account: 'Livret' }), [
    { on: '2026-05-07', counterparty: 'Compte joint', amount: eur('60.00') },
    { on: '2026-05-06', counterparty: 'Livret', amount: eur('100.00') },
    { on: '2026-05-05', counterparty: 'Banque', amount: eur('8.00') },
    { on: '2026-05-04', counterparty: 'Notaire', amount: eur('30.00') },
  ])
})
