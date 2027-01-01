import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// An amount longer than an account can hold is a slip: refused as an amount, it leaves no trace.
useCase('investments.operation.amount-too-large', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('1000.00'), openedOn: '2026-01-01' })
  const fee = { account: 'PEA', type: 'fee', on: '2026-06-01' } as const
  assert.equal(await act.proposeOperation({ ...fee, amount: eur('12345678901.00') }), 'bad_amount')
  assert.deepEqual(await act.readOperations(), [])
})
