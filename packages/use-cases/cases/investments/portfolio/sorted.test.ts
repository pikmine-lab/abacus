import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Each criterion orders the holdings its own way; one without a price comes last
// where a price is needed to rank it.
useCase('investments.portfolio.sorted', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'CTO', opening: eur('2000.00'), openedOn: '2026-05-01' })
  for (const [asset, quantity, amount, price] of [
    ['Alpha', '10', '250.00', '30.00'],
    ['Bravo', '2', '300.00', '200.00'],
    ['Charlie', '5', '480.00', '100.00'],
    ['Delta', '3', '90.00', null],
  ] as const) {
    await arrange.followUnquotedAsset({ name: asset, nature: 'fund' })
    await arrange.recordOperation({
      account: 'CTO',
      type: 'buy',
      asset,
      quantity,
      amount: eur(amount),
      on: '2026-06-01',
    })
    if (price) await arrange.setAssetPrice({ asset, price: eur(price), on: '2026-06-01' })
  }
  const orderedOn = async (sort?: Parameters<typeof act.readPositions>[0]) =>
    (await act.readPositions(sort)).map(({ asset }) => asset).join(' ')
  // Worth 300, 400 and 500, for a gain of 50, 100 and 20.
  assert.equal(await orderedOn(), 'Charlie Bravo Alpha Delta')
  assert.equal(await orderedOn('value'), 'Charlie Bravo Alpha Delta')
  assert.equal(await orderedOn('name'), 'Alpha Bravo Charlie Delta')
  assert.equal(await orderedOn('quantity'), 'Alpha Charlie Delta Bravo')
  assert.equal(await orderedOn('price'), 'Bravo Charlie Alpha Delta')
  assert.equal(await orderedOn('gain'), 'Bravo Alpha Charlie Delta')
})
