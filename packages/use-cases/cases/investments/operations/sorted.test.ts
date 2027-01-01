import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Each criterion orders the operations its own way, the most recent first when
// they tie; what has no asset or no quantity comes last.
useCase('investments.operation.sorted', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'CTO', opening: eur('1000.00'), openedOn: '2026-04-01' })
  await arrange.followUnquotedAsset({ name: 'Fonds Alpha', nature: 'fund' })
  await arrange.followUnquotedAsset({ name: 'Fonds Bravo', nature: 'fund' })
  for (const operation of [
    { type: 'buy', asset: 'Fonds Bravo', quantity: '10', amount: eur('100.00'), on: '2026-05-01' },
    { type: 'buy', asset: 'Fonds Alpha', quantity: '4', amount: eur('400.00'), on: '2026-05-02' },
    { type: 'sell', asset: 'Fonds Bravo', quantity: '5', amount: eur('60.00'), on: '2026-05-03' },
    { type: 'dividend', asset: 'Fonds Alpha', amount: eur('30.00'), on: '2026-05-04' },
    { type: 'fee', amount: eur('200.00'), on: '2026-05-05' },
  ] as const)
    await arrange.recordOperation({ account: 'CTO', ...operation })

  for (const [sort, days] of [
    ['date', '5 4 3 2 1'],
    ['type', '2 1 4 5 3'],
    ['asset', '4 2 3 1 5'],
    ['quantity', '1 3 2 5 4'],
    ['amount', '2 5 1 3 4'],
  ] as const)
    assert.equal(
      (await act.readOperations({ sort })).map(({ on }) => Number(on.slice(-2))).join(' '),
      days,
      sort,
    )
})
