import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A transfer from an account to itself moves nothing: nothing was put in, nothing was made.
useCase('investments.portfolio.transfer-to-itself', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('1000.00'), openedOn: '2026-05-01' })
  await arrange.followUnquotedAsset({ name: 'SCPI Rivage', nature: 'real_estate' })
  await arrange.setAssetPrice({ asset: 'SCPI Rivage', price: eur('110.00'), on: '2026-06-01' })
  const bought = { account: 'PEA', type: 'buy', asset: 'SCPI Rivage' } as const
  await arrange.recordOperation({ ...bought, quantity: '1', amount: eur('100.00'), on: '2026-06-02' })
  await arrange.declareTransfer({ from: 'PEA', to: 'PEA', amount: eur('500.00'), on: '2026-06-03' })
  assert.deepEqual(await act.readPerformance(), eur('10.00'))
})
