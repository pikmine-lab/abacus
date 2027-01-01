import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A purchase covers the sales that follow it: lowered under them, moved after
// them or deleted, it would leave one selling what was not held. Each is refused.
useCase('investments.operation.correct-uncovers-a-sale', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('6000.00'), openedOn: '2026-05-01' })
  await arrange.followInstrument({ query: 'amundi world', ticker: 'WRLD.PA', as: 'Amundi World' })
  await arrange.recordOperation({
    account: 'PEA',
    type: 'buy',
    asset: 'Amundi World',
    quantity: '10',
    amount: eur('5000.00'),
    on: '2026-06-01',
  })
  await arrange.recordOperation({
    account: 'PEA',
    type: 'sell',
    asset: 'Amundi World',
    quantity: '8',
    amount: eur('4160.00'),
    on: '2026-06-10',
  })
  const purchase = { type: 'buy', asset: 'Amundi World', on: '2026-06-01' } as const

  assert.equal(await act.proposeCorrection(purchase, { quantity: '7.5' }), 'oversold')
  assert.equal(await act.proposeCorrection(purchase, { on: '2026-06-12' }), 'oversold')
  assert.equal(await act.proposeDeletion(purchase), 'oversold')
  assert.deepEqual(await act.readOperations(), [
    { type: 'sell', asset: 'Amundi World', quantity: '8', amount: eur('4160.00'), on: '2026-06-10' },
    { type: 'buy', asset: 'Amundi World', quantity: '10', amount: eur('5000.00'), on: '2026-06-01' },
  ])
  assert.deepEqual(await act.readInvestmentAccounts(), [
    { account: 'PEA', cash: eur('5160.00'), value: eur('6200.00') },
  ])
})
