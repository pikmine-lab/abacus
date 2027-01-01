import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// The cash follows what an operation says now: corrected, the account gets the
// difference back, and deleted, all of it.
useCase('investments.operation.money-comes-back', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('6000.00'), openedOn: '2026-05-01' })
  await arrange.followInstrument({ query: 'amundi world', ticker: 'WRLD.PA', as: 'Amundi World' })
  const purchase = { type: 'buy', asset: 'Amundi World', on: '2026-06-01' } as const
  await arrange.recordOperation({ ...purchase, account: 'PEA', quantity: '10', amount: eur('5000.00') })
  await act.correctOperation(purchase, { amount: eur('4800.00') })
  assert.deepEqual(await act.readInvestmentAccounts(), [
    { account: 'PEA', cash: eur('1200.00'), value: eur('6400.00') },
  ])
  await act.deleteOperation(purchase)
  assert.deepEqual(await act.readInvestmentAccounts(), [
    { account: 'PEA', cash: eur('6000.00'), value: eur('6000.00') },
  ])
})
