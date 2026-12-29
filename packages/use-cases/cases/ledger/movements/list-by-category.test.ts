import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A category's movements, incomes included; one of the same group is another category.
useCase('ledger.movement.list-by-category', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createCategory({ name: 'Courses', group: 'Quotidien' })
  await arrange.createCategory({ name: 'Restaurants', group: 'Quotidien' })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('25.00'),
    payee: 'Primeur',
    on: '2026-05-04',
  })
  await arrange.fileMovement({ movement: { counterparty: 'Primeur', on: '2026-05-04' }, category: 'Courses' })
  await arrange.declareIncome({
    account: 'Compte courant',
    amount: eur('5.00'),
    payer: 'Épicerie',
    on: '2026-05-05',
  })
  await arrange.fileMovement({
    movement: { counterparty: 'Épicerie', on: '2026-05-05' },
    category: 'Courses',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('18.00'),
    payee: 'Le Zinc',
    on: '2026-05-06',
  })
  await arrange.fileMovement({
    movement: { counterparty: 'Le Zinc', on: '2026-05-06' },
    category: 'Restaurants',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('12.00'),
    payee: 'Boulangerie',
    on: '2026-05-07',
  })

  assert.deepEqual(await act.readMovements({ category: 'Courses' }), [
    { on: '2026-05-05', counterparty: 'Épicerie', amount: eur('5.00') },
    { on: '2026-05-04', counterparty: 'Primeur', amount: eur('25.00') },
  ])
})
