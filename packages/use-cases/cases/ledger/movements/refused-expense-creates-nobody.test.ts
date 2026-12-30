import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Neither the payee nor who owes a share is known yet, and the share is above
// the expense: the refusal leaves nothing of what the gesture had begun.
useCase('ledger.movement.refused-expense-creates-nobody', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  const expense = {
    account: 'Compte courant',
    amount: eur('90.00'),
    payee: 'Bistrot du Port',
    on: '2026-06-10',
  }
  const shared = (amount: string) =>
    act.declareSharedExpense({ ...expense, shares: [{ debtor: 'Camille', amount: eur(amount) }] })

  await assert.rejects(shared('120.00'))
  assert.deepEqual(await act.readActors(), [])
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('1000.00'))

  await shared('30.00')
  assert.deepEqual((await act.readActors()).map(({ name }) => name).sort(), ['Bistrot du Port', 'Camille'])
})
