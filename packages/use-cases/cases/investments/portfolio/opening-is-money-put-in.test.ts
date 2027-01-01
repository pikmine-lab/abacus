import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// What an account already held when it was opened is money put in, from its day
// on, like a transfer: nothing was made by opening an account.
useCase('investments.portfolio.opening-is-money-put-in', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('6000.00'), openedOn: '2026-05-01' })
  await arrange.followInstrument({ query: 'amundi world', ticker: 'WRLD.PA', as: 'Amundi World' })
  await arrange.recordOperation({
    account: 'PEA',
    type: 'buy',
    asset: 'Amundi World',
    quantity: '10',
    amount: eur('5000.00'),
    on: '2026-06-01',
  })
  assert.deepEqual(await act.readPerformance(), eur('200.00'))

  await arrange.createInvestmentAccount({ name: 'CTO', opening: eur('1000.00'), openedOn: '2026-06-10' })
  assert.deepEqual(await act.readValuationHistory(), {
    first: {
      on: '2026-06-01',
      value: eur('6200.00'),
      contributions: eur('6000.00'),
      performance: eur('200.00'),
    },
    last: {
      on: '2026-06-15',
      value: eur('7200.00'),
      contributions: eur('7000.00'),
      performance: eur('200.00'),
    },
  })
})
