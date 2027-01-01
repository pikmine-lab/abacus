import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// The average cost follows the operations one by one: the sale leaves 5 that cost
// 2500, and 5 more for 3500 make 10 at 600. All that was paid over all that was
// bought would say 566.67.
useCase('investments.portfolio.average-cost', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('6000.00'), openedOn: '2026-05-01' })
  await arrange.followInstrument({ query: 'amundi world', ticker: 'WRLD.PA', as: 'Amundi World' })
  const trade = { account: 'PEA', asset: 'Amundi World' }
  for (const [type, quantity, amount, on] of [
    ['buy', '10', '5000.00', '2026-06-01'],
    ['sell', '5', '2600.00', '2026-06-05'],
    ['buy', '5', '3500.00', '2026-06-10'],
  ] as const)
    await arrange.recordOperation({ ...trade, type, quantity, amount: eur(amount), on })
  assert.deepEqual(await act.readPositions(), [
    {
      asset: 'Amundi World',
      quantity: '10',
      averageCost: eur('600.00'),
      price: eur('520.00'),
      value: eur('5200.00'),
      gain: eur('-800.00'),
    },
  ])
})
