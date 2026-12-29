import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// An actor's movements in both directions: what was paid to it and what it paid.
useCase('ledger.movement.list-by-actor', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('60.00'),
    payee: 'Garage',
    on: '2026-05-04',
  })
  await arrange.declareIncome({
    account: 'Compte courant',
    amount: eur('15.00'),
    payer: 'Garage',
    on: '2026-05-06',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('12.00'),
    payee: 'Boulangerie',
    on: '2026-05-07',
  })
  await arrange.declareIncome({
    account: 'Compte courant',
    amount: eur('900.00'),
    payer: 'Employeur',
    on: '2026-05-08',
  })

  assert.deepEqual(await act.readMovements({ actor: 'Garage' }), [
    { on: '2026-05-06', counterparty: 'Garage', amount: eur('15.00') },
    { on: '2026-05-04', counterparty: 'Garage', amount: eur('60.00') },
  ])
})
