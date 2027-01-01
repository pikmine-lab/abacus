import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A share quoted in dollars is read in euros, in the list as on its own page.
useCase('investments.portfolio.foreign-quote', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'CTO', opening: eur('1000.00'), openedOn: '2026-05-01' })
  await arrange.followInstrument({ query: 'acme', ticker: 'ACME', as: 'Acme' })
  await arrange.recordOperation({
    account: 'CTO',
    type: 'buy',
    asset: 'Acme',
    quantity: '5',
    amount: eur('700.00'),
    on: '2026-06-01',
  })
  const figures = {
    quantity: '5',
    averageCost: eur('140.00'),
    price: eur('154.80'),
    value: eur('774.00'),
    gain: eur('74.00'),
  }
  assert.deepEqual(await act.readPositions(), [{ asset: 'Acme', ...figures }])
  assert.deepEqual(await act.readAsset('Acme'), {
    ...figures,
    costBasis: eur('700.00'),
    operations: [{ type: 'buy', quantity: '5', amount: eur('700.00'), on: '2026-06-01' }],
  })
})
