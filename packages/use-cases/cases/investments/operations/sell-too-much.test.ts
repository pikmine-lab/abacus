import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Selling more than the account holds is a slip, whatever another account holds of
// the same asset: refused, it leaves everything as it was.
useCase('investments.operation.sell-too-much', async ({ arrange, act }) => {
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
  await arrange.createInvestmentAccount({ name: 'CTO', opening: eur('11000.00'), openedOn: '2026-05-01' })
  await arrange.recordOperation({
    account: 'CTO',
    type: 'buy',
    asset: 'Amundi World',
    quantity: '20',
    amount: eur('10000.00'),
    on: '2026-05-20',
  })
  const refusal = await act.proposeOperation({
    account: 'PEA',
    type: 'sell',
    asset: 'Amundi World',
    quantity: '10.5',
    amount: eur('5460.00'),
    on: '2026-06-12',
  })
  assert.equal(refusal, 'oversold')
  assert.deepEqual(await act.readOperations(), [
    { type: 'buy', asset: 'Amundi World', quantity: '10', amount: eur('5000.00'), on: '2026-06-01' },
    { type: 'buy', asset: 'Amundi World', quantity: '20', amount: eur('10000.00'), on: '2026-05-20' },
  ])
  const accounts = await act.readInvestmentAccounts()
  assert.deepEqual(
    accounts.sort((a, b) => a.account.localeCompare(b.account)),
    [
      { account: 'CTO', cash: eur('1000.00'), value: eur('11400.00') },
      { account: 'PEA', cash: eur('1000.00'), value: eur('6200.00') },
    ],
  )
})
