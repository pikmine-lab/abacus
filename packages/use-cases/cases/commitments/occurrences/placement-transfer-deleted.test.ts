import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Confirming a placement writes a transfer and the purchase it paid. The transfer
// deleted, the money is back where it came from and the purchase still stands,
// paid from what the investment account holds.
useCase('commitments.occurrence.placement-transfer-deleted', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('500.00'), openedOn: '2026-05-01' })
  await arrange.followUnquotedAsset({ name: 'Fonds Monde', nature: 'fund' })
  await arrange.setAssetPrice({ asset: 'Fonds Monde', price: eur('90.00'), on: '2026-06-01' })
  await arrange.createInvestmentPlan({
    label: 'Versement Fonds Monde',
    from: 'Compte courant',
    to: 'PEA',
    asset: 'Fonds Monde',
    amount: eur('200.00'),
    firstDueOn: '2026-06-10',
  })
  await arrange.confirmPlacement({ plan: 'Versement Fonds Monde', quantity: '2.5' })
  await act.deleteMovement({ counterparty: 'PEA', on: '2026-06-10' })

  assert.deepEqual(await act.readOperations(), [
    { type: 'buy', asset: 'Fonds Monde', quantity: '2.5', amount: eur('200.00'), on: '2026-06-10' },
  ])
  assert.deepEqual(await act.readPositions(), [
    {
      asset: 'Fonds Monde',
      quantity: '2.5',
      averageCost: eur('80.00'),
      price: eur('90.00'),
      value: eur('225.00'),
      gain: eur('25.00'),
    },
  ])
  assert.deepEqual(await act.readInvestmentAccounts(), [
    { account: 'PEA', cash: eur('300.00'), value: eur('525.00') },
  ])
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('1000.00'))
})
