import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A share quoted in pence: found in pounds, and read in euros at the day's rate,
// its price and its history alike.
useCase('investments.instrument.priced-in-pence', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('1000.00'), openedOn: '2026-05-01' })
  assert.deepEqual(await act.searchInstruments('britannia'), [
    { name: 'Britannia Pence plc', ticker: 'PNCE.L', price: { amount: '12.00', currency: 'GBP' } },
  ])
  await arrange.followInstrument({ query: 'britannia', ticker: 'PNCE.L', as: 'Britannia' })
  await arrange.recordOperation({
    account: 'PEA',
    type: 'buy',
    asset: 'Britannia',
    quantity: '10',
    amount: eur('100.00'),
    on: '2026-06-01',
  })
  // 1200 pence are 12 pounds, at 1.15 euros each.
  assert.deepEqual(await act.readPositions(), [
    {
      asset: 'Britannia',
      quantity: '10',
      averageCost: eur('10.00'),
      price: eur('13.80'),
      value: eur('138.00'),
      gain: eur('38.00'),
    },
  ])
  const history = await act.readPriceHistory('Britannia')
  assert.deepEqual([history.first.price, history.last.price], [eur('13.80'), eur('13.80')])
})
