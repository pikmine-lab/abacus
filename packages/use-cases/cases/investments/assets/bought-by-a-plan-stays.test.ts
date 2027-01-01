import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// An asset a scheduled placement buys is not forgotten, even before its first purchase.
useCase('investments.asset.bought-by-a-plan-stays', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('1000.00'), openedOn: '2026-05-01' })
  await arrange.followUnquotedAsset({ name: 'Fonds Monde', nature: 'fund' })
  await arrange.createInvestmentPlan({
    label: 'Versement mensuel',
    from: 'Compte courant',
    to: 'PEA',
    asset: 'Fonds Monde',
    amount: eur('200.00'),
    firstDueOn: '2026-07-10',
  })
  assert.equal(await act.proposeStopFollowing('Fonds Monde'), 'asset_has_plans')
  assert.deepEqual(
    (await act.readFollowedAssets()).map((asset) => asset.name),
    ['Fonds Monde'],
  )
})
