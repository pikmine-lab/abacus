import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Nothing happens on a day the calendar does not have.
useCase('investments.operation.impossible-day', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('1000.00'), openedOn: '2026-01-01' })
  const fee = { account: 'PEA', type: 'fee', amount: eur('12.00') } as const
  assert.equal(await act.proposeOperation({ ...fee, on: '2026-02-30' }), 'bad_day')
  assert.deepEqual(await act.readOperations(), [])
})
