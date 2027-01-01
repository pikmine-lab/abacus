import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A broker shows a price per unit: given one, the operation is worth that price
// times the quantity, to the nearest cent: 51.957 here, then 26.741.
useCase('investments.operation.unit-price', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('100.00'), openedOn: '2026-05-01' })
  await arrange.followUnquotedAsset({ name: 'SCPI Rivage', nature: 'real_estate' })
  const trade = { account: 'PEA', asset: 'SCPI Rivage' }
  await act.recordOperation({
    ...trade,
    type: 'buy',
    quantity: '2.3',
    unitPrice: eur('22.59'),
    on: '2026-06-01',
  })
  await act.recordOperation({
    ...trade,
    type: 'sell',
    quantity: '1.1',
    unitPrice: eur('24.31'),
    on: '2026-06-12',
  })
  assert.deepEqual(await act.readOperations(), [
    { type: 'sell', asset: 'SCPI Rivage', quantity: '1.1', amount: eur('26.74'), on: '2026-06-12' },
    { type: 'buy', asset: 'SCPI Rivage', quantity: '2.3', amount: eur('51.96'), on: '2026-06-01' },
  ])
})
