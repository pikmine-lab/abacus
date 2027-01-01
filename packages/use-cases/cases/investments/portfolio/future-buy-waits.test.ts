import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// What is bought on a day to come is not held yet: its units wait for that day, as its money does.
useCase('investments.portfolio.future-buy-waits', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('1000.00'), openedOn: '2026-05-01' })
  await arrange.followUnquotedAsset({ name: 'SCPI Rivage', nature: 'real_estate' })
  await arrange.setAssetPrice({ asset: 'SCPI Rivage', price: eur('110.00'), on: '2026-06-01' })
  const bought = { account: 'PEA', type: 'buy', asset: 'SCPI Rivage' } as const
  await arrange.recordOperation({ ...bought, quantity: '1', amount: eur('100.00'), on: '2026-06-02' })
  await arrange.recordOperation({ ...bought, quantity: '4', amount: eur('400.00'), on: '2026-07-01' })
  assert.deepEqual(await act.readPositions(), [
    {
      asset: 'SCPI Rivage',
      quantity: '1',
      averageCost: eur('100.00'),
      price: eur('110.00'),
      value: eur('110.00'),
      gain: eur('10.00'),
    },
  ])
  assert.deepEqual(await act.readPerformance(), eur('10.00'))
})
