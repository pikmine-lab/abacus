import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// What no market quotes is read under the nature its holder gave it, beside the
// quoted ones. The heaviest mass comes first, then the heaviest holding in it,
// though the heaviest holding of all is here in another mass.
useCase('investments.portfolio.masses', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('16000.00'), openedOn: '2026-05-01' })
  await arrange.followInstrument({ query: 'amundi world', ticker: 'WRLD.PA', as: 'Amundi World' })
  await arrange.followInstrument({ query: 'acme', ticker: 'ACME', as: 'Acme' })
  await arrange.followUnquotedAsset({ name: 'SCPI Rivage', nature: 'real_estate' })
  await arrange.followUnquotedAsset({ name: 'Parts Startup', nature: 'equity' })
  await arrange.setAssetPrice({ asset: 'SCPI Rivage', price: eur('2650.00'), on: '2026-06-01' })
  await arrange.setAssetPrice({ asset: 'Parts Startup', price: eur('100.00'), on: '2026-06-01' })
  const bought: [asset: string, quantity: string, amount: string][] = [
    ['Amundi World', '10', '5000.00'],
    ['Acme', '15', '2100.00'],
    ['SCPI Rivage', '2', '5000.00'],
    ['Parts Startup', '32', '3000.00'],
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
  assert.deepEqual(await act.readMasses(), [
    {
      nature: 'equity',
      assets: ['Parts Startup', 'Acme'],
      value: eur('5522.00'),
      gain: eur('422.00'),
      unpriced: 0,
    },
    {
      nature: 'real_estate',
      assets: ['SCPI Rivage'],
      value: eur('5300.00'),
      gain: eur('300.00'),
      unpriced: 0,
    },
    {
      nature: 'fund',
      assets: ['Amundi World'],
      value: eur('5200.00'),
      gain: eur('200.00'),
      unpriced: 0,
    },
  ])
})
