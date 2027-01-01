import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A holding without a price is worth nothing known, rather than zero: its mass
// then has no gain, and what the placements made cannot be told.
useCase('investments.portfolio.unpriced', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('4000.00'), openedOn: '2026-05-01' })
  await arrange.followInstrument({ query: 'acme', ticker: 'ACME', as: 'Acme' })
  await arrange.followUnquotedAsset({ name: 'Parts Startup', nature: 'equity' })
  await arrange.followUnquotedAsset({ name: 'SCPI Rivage', nature: 'real_estate' })
  const bought: [asset: string, quantity: string, amount: string][] = [
    ['Acme', '10', '1400.00'],
    ['Parts Startup', '5', '1000.00'],
    ['SCPI Rivage', '2', '400.00'],
  ]
  for (const [asset, quantity, amount] of bought)
    await arrange.recordOperation({
      account: 'PEA',
      type: 'buy',
      asset,
      quantity,
      amount: eur(amount),
      on: '2026-06-01',
    })
  assert.deepEqual(await act.readPositions(), [
    {
      asset: 'Acme',
      quantity: '10',
      averageCost: eur('140.00'),
      price: eur('154.80'),
      value: eur('1548.00'),
      gain: eur('148.00'),
    },
    {
      asset: 'Parts Startup',
      quantity: '5',
      averageCost: eur('200.00'),
      price: null,
      value: null,
      gain: null,
    },
    {
      asset: 'SCPI Rivage',
      quantity: '2',
      averageCost: eur('200.00'),
      price: null,
      value: null,
      gain: null,
    },
  ])
  assert.deepEqual(await act.readMasses(), [
    {
      nature: 'equity',
      assets: ['Acme', 'Parts Startup'],
      value: eur('1548.00'),
      gain: null,
      unpriced: 1,
    },
    { nature: 'real_estate', assets: ['SCPI Rivage'], value: null, gain: null, unpriced: 1 },
  ])
  assert.equal(await act.readPerformance(), null)
})
