import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A quantity is kept to eight decimals: one that comes to nothing there is no quantity.
useCase('investments.operation.quantity-too-small', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('1000.00'), openedOn: '2026-01-01' })
  await arrange.followUnquotedAsset({ name: 'Fonds Monde', nature: 'fund' })
  const refusal = await act.proposeOperation({
    account: 'PEA',
    type: 'buy',
    asset: 'Fonds Monde',
    quantity: '0.000000004',
    amount: eur('100.00'),
    on: '2026-06-01',
  })
  assert.equal(refusal, 'needs_quantity')
  assert.deepEqual(await act.readOperations(), [])
})
