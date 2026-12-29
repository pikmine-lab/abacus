import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Read by the month they are about, movements leave the month they were paid in
// for the one they were attached to, and a window covers whole months. Unasked,
// the reading is the one the person counts in.
useCase('ledger.movement.list-reading-accrual', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('10.00'),
    payee: 'Boulangerie',
    on: '2026-04-15',
  })
  await arrange.declareIncome({
    account: 'Compte courant',
    amount: eur('900.00'),
    payer: 'Employeur',
    on: '2026-04-30',
  })
  await arrange.attachMovementToMonth({
    movement: { counterparty: 'Employeur', on: '2026-04-30' },
    month: '2026-05',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('40.00'),
    payee: 'Primeur',
    on: '2026-05-04',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('60.00'),
    payee: 'Garage',
    on: '2026-05-12',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('75.00'),
    payee: 'Électricien',
    on: '2026-05-13',
  })
  await arrange.attachMovementToMonth({
    movement: { counterparty: 'Électricien', on: '2026-05-13' },
    month: '2026-04',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('22.00'),
    payee: 'Coiffeur',
    on: '2026-05-28',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('35.00'),
    payee: 'Fleuriste',
    on: '2026-06-02',
  })
  const days = { from: '2026-05-10', to: '2026-05-20' }
  const settled = [
    { on: '2026-05-13', counterparty: 'Électricien', amount: eur('75.00') },
    { on: '2026-05-12', counterparty: 'Garage', amount: eur('60.00') },
  ]
  const accrued = [
    { on: '2026-05-28', counterparty: 'Coiffeur', amount: eur('22.00') },
    { on: '2026-05-12', counterparty: 'Garage', amount: eur('60.00') },
    { on: '2026-05-04', counterparty: 'Primeur', amount: eur('40.00') },
    { on: '2026-04-30', counterparty: 'Employeur', amount: eur('900.00') },
  ]

  assert.deepEqual(await act.readMovements(days), settled)
  assert.deepEqual(await act.readMovements({ ...days, reading: 'accrual' }), accrued)

  await arrange.setReadingPreference('accrual')
  assert.deepEqual(await act.readMovements(days), accrued)
  assert.deepEqual(await act.readMovements({ ...days, reading: 'cash' }), settled)
})
