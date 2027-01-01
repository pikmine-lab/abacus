import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Money on its way is not put in yet: counted before its day, it would read as a loss.
useCase('investments.portfolio.future-transfer-waits', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('5000.00'), openedOn: '2026-01-01' })
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('1000.00'), openedOn: '2026-05-01' })
  await arrange.followUnquotedAsset({ name: 'SCPI Rivage', nature: 'real_estate' })
  await arrange.setAssetPrice({ asset: 'SCPI Rivage', price: eur('110.00'), on: '2026-06-01' })
  const bought = { account: 'PEA', type: 'buy', asset: 'SCPI Rivage' } as const
  await arrange.recordOperation({ ...bought, quantity: '1', amount: eur('100.00'), on: '2026-06-02' })
  await arrange.declareTransfer({
    from: 'Compte courant',
    to: 'PEA',
    amount: eur('500.00'),
    on: '2026-07-01',
  })
  assert.deepEqual(await act.readPerformance(), eur('10.00'))
})
