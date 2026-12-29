import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// What is left to categorise is an expense or an income: a transfer never carries
// a category, a refund takes the one of its advance, and money received for a
// commitment the one of its occurrences.
useCase('ledger.movement.list-to-categorise', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createAccount({ name: 'Livret', opening: eur('1000.00') })
  await arrange.createCategory({ name: 'Courses' })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('25.00'),
    payee: 'Primeur',
    on: '2026-05-04',
  })
  await arrange.fileMovement({ movement: { counterparty: 'Primeur', on: '2026-05-04' }, category: 'Courses' })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('12.00'),
    payee: 'Boulangerie',
    on: '2026-05-05',
  })
  await arrange.declareIncome({
    account: 'Compte courant',
    amount: eur('150.00'),
    payer: 'Brocante',
    on: '2026-05-06',
  })
  await arrange.declareTransfer({
    from: 'Compte courant',
    to: 'Livret',
    amount: eur('100.00'),
    on: '2026-05-07',
  })
  await arrange.declareSharedExpense({
    account: 'Compte courant',
    amount: eur('90.00'),
    payee: 'Le Zinc',
    on: '2026-05-08',
    shares: [{ debtor: 'Alex', amount: eur('30.00') }],
  })
  await arrange.fileMovement({ movement: { counterparty: 'Le Zinc', on: '2026-05-08' }, category: 'Courses' })
  await arrange.refundShare({
    expense: { counterparty: 'Le Zinc', on: '2026-05-08' },
    debtor: 'Alex',
    amount: eur('30.00'),
    on: '2026-05-11',
  })
  await arrange.createSubscription({
    label: 'Salle de sport',
    payee: 'Gymnase',
    account: 'Compte courant',
    amount: eur('40.00'),
    firstDueOn: '2026-07-05',
  })
  await arrange.receiveForCommitment({
    commitment: 'Salle de sport',
    account: 'Compte courant',
    payer: 'Camille',
    amount: eur('80.00'),
    on: '2026-05-12',
  })

  assert.deepEqual(await act.readMovements({ category: null }), [
    { on: '2026-05-06', counterparty: 'Brocante', amount: eur('150.00') },
    { on: '2026-05-05', counterparty: 'Boulangerie', amount: eur('12.00') },
  ])
})
