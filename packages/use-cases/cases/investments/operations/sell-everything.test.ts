import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Once all of it is sold nothing is held any more, and what is bought again
// starts from its own cost.
useCase('investments.operation.sell-everything', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('6000.00'), openedOn: '2026-05-01' })
  await arrange.followInstrument({ query: 'amundi world', ticker: 'WRLD.PA', as: 'Amundi World' })
  const trade = { account: 'PEA', asset: 'Amundi World' }
  await arrange.recordOperation({
    ...trade,
    type: 'buy',
    quantity: '10',
    amount: eur('5000.00'),
    on: '2026-06-01',
  })
  await act.recordOperation({
    ...trade,
    type: 'sell',
    quantity: '10',
    amount: eur('5100.00'),
    on: '2026-06-10',
  })
  assert.deepEqual(await act.readPositions(), [])
  await act.recordOperation({
    ...trade,
    type: 'buy',
    quantity: '2',
    amount: eur('1080.00'),
    on: '2026-06-12',
  })
  assert.deepEqual(await act.readPositions(), [
    {
      asset: 'Amundi World',
      quantity: '2',
      averageCost: eur('540.00'),
      price: eur('520.00'),
      value: eur('1040.00'),
      gain: eur('-40.00'),
    },
  ])
})
