import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// By category, A to Z unless asked otherwise. What carries none comes last, both ways.
useCase('ledger.movement.list-sorted-by-category', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createAccount({ name: 'Livret', opening: eur('1000.00') })
  await arrange.createCategory({ name: 'Transport' })
  await arrange.createCategory({ name: 'Courses' })
  await arrange.createCategory({ name: 'Énergie' })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('60.00'),
    payee: 'Garage',
    on: '2026-05-04',
  })
  await arrange.fileMovement({
    movement: { counterparty: 'Garage', on: '2026-05-04' },
    category: 'Transport',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('12.00'),
    payee: 'Boulangerie',
    on: '2026-05-05',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('20.00'),
    payee: 'Primeur',
    on: '2026-05-06',
  })
  await arrange.fileMovement({ movement: { counterparty: 'Primeur', on: '2026-05-06' }, category: 'Courses' })
  await arrange.declareTransfer({
    from: 'Compte courant',
    to: 'Livret',
    amount: eur('100.00'),
    on: '2026-05-07',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('75.00'),
    payee: 'Électricien',
    on: '2026-05-08',
  })
  await arrange.fileMovement({
    movement: { counterparty: 'Électricien', on: '2026-05-08' },
    category: 'Énergie',
  })
  const counterparties = async (filter: Parameters<typeof act.readMovements>[0]) =>
    (await act.readMovements(filter)).map((m) => m.counterparty)

  assert.deepEqual(await counterparties({ sort: 'category' }), [
    'Primeur',
    'Électricien',
    'Garage',
    'Livret',
    'Boulangerie',
  ])
  assert.deepEqual(await counterparties({ sort: 'category', direction: 'desc' }), [
    'Garage',
    'Électricien',
    'Primeur',
    'Livret',
    'Boulangerie',
  ])
})
