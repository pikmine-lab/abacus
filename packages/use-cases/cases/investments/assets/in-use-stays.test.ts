import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// An asset is forgotten only while nothing rests on it: never once it was traded,
// even if all of it was sold since, nor while a scheduled placement buys it.
useCase('investments.asset.in-use-stays', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('1000.00'), openedOn: '2026-05-01' })
  await arrange.followInstrument({ query: 'acme', ticker: 'ACME', as: 'Acme' })
  const trade = { account: 'PEA', asset: 'Acme', quantity: '5' }
  await arrange.recordOperation({ ...trade, type: 'buy', amount: eur('700.00'), on: '2026-06-01' })
  await arrange.recordOperation({ ...trade, type: 'sell', amount: eur('750.00'), on: '2026-06-12' })
  await arrange.followUnquotedAsset({ name: 'Fonds Monde', nature: 'fund' })
  await arrange.createInvestmentPlan({
    label: 'Versement mensuel',
    from: 'Compte courant',
    to: 'PEA',
    asset: 'Fonds Monde',
    amount: eur('200.00'),
    firstDueOn: '2026-07-10',
  })
  assert.equal(await act.proposeStopFollowing('Acme'), 'asset_has_operations')
  assert.equal(await act.proposeStopFollowing('Fonds Monde'), 'asset_has_plans')
  assert.deepEqual((await act.readFollowedAssets()).map((asset) => asset.name).sort(), [
    'Acme',
    'Fonds Monde',
  ])
})
