import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Each kind on its own: the expenses, the incomes, the transfers.
useCase('ledger.movement.list-by-kind', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createAccount({ name: 'Livret', opening: eur('1000.00') })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('12.00'),
    payee: 'Boulangerie',
    on: '2026-05-04',
  })
  await arrange.declareIncome({
    account: 'Compte courant',
    amount: eur('900.00'),
    payer: 'Employeur',
    on: '2026-05-05',
  })
  await arrange.declareTransfer({
    from: 'Compte courant',
    to: 'Livret',
    amount: eur('100.00'),
    on: '2026-05-06',
  })

  assert.deepEqual(await act.readMovements({ kind: 'expense' }), [
    { on: '2026-05-04', counterparty: 'Boulangerie', amount: eur('12.00') },
  ])
  assert.deepEqual(await act.readMovements({ kind: 'income' }), [
    { on: '2026-05-05', counterparty: 'Employeur', amount: eur('900.00') },
  ])
  assert.deepEqual(await act.readMovements({ kind: 'transfer' }), [
    { on: '2026-05-06', counterparty: 'Livret', amount: eur('100.00') },
  ])
})
