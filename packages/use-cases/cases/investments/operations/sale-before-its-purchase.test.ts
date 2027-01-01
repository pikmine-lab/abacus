import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A sale is covered by what was held on its own day: a purchase dated later covers none of it.
useCase('investments.operation.sale-before-its-purchase', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('6000.00'), openedOn: '2026-05-01' })
  await arrange.followInstrument({ query: 'amundi world', ticker: 'WRLD.PA', as: 'Amundi World' })
  const purchase = { type: 'buy', asset: 'Amundi World', quantity: '10', amount: eur('5000.00') } as const
  await arrange.recordOperation({ ...purchase, account: 'PEA', on: '2026-06-10' })
  const refusal = await act.proposeOperation({
    account: 'PEA',
    type: 'sell',
    asset: 'Amundi World',
    quantity: '4',
    amount: eur('2080.00'),
    on: '2026-06-05',
  })
  assert.equal(refusal, 'oversold')
  assert.deepEqual(await act.readOperations(), [{ ...purchase, on: '2026-06-10' }])
})
