import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// By name, accents and case aside, A to Z unless asked otherwise. A transfer ranks
// by the account it left, and the same name reads the most recent first, both ways.
useCase('ledger.movement.list-sorted-by-counterparty', async ({ arrange, act }) => {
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
    payee: 'Épicerie',
    on: '2026-05-05',
  })
  await arrange.declareIncome({
    account: 'Compte courant',
    amount: eur('900.00'),
    payer: 'Garage',
    on: '2026-05-06',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('30.00'),
    payee: 'Épicerie',
    on: '2026-05-07',
  })
  await arrange.declareTransfer({
    from: 'Compte courant',
    to: 'Livret',
    amount: eur('100.00'),
    on: '2026-05-08',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('12.00'),
    payee: 'boulangerie',
    on: '2026-05-11',
  })

  const baker = { on: '2026-05-11', counterparty: 'boulangerie', amount: eur('12.00') }
  const transfer = { on: '2026-05-08', counterparty: 'Livret', amount: eur('100.00') }
  const grocer = [
    { on: '2026-05-07', counterparty: 'Épicerie', amount: eur('30.00') },
    { on: '2026-05-05', counterparty: 'Épicerie', amount: eur('9.00') },
  ]
  const garage = { on: '2026-05-06', counterparty: 'Garage', amount: eur('900.00') }
  const greengrocer = { on: '2026-05-04', counterparty: 'Primeur', amount: eur('20.00') }
  assert.deepEqual(await act.readMovements({ sort: 'counterparty' }), [
    baker,
    transfer,
    ...grocer,
    garage,
    greengrocer,
  ])
  assert.deepEqual(await act.readMovements({ sort: 'counterparty', direction: 'desc' }), [
    greengrocer,
    garage,
    ...grocer,
    transfer,
    baker,
  ])
})
