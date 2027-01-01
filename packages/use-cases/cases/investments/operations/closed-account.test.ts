import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A closed account keeps its history and takes nothing more.
useCase('investments.operation.closed-account', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('1000.00'), openedOn: '2026-05-01' })
  await arrange.createInvestmentAccount({
    name: 'CTO ancien',
    opening: eur('1000.00'),
    openedOn: '2026-05-01',
  })
  await arrange.followInstrument({ query: 'acme', ticker: 'ACME', as: 'Acme' })
  await arrange.closeAccount('CTO ancien')
  const refusal = await act.proposeOperation({
    account: 'CTO ancien',
    type: 'buy',
    asset: 'Acme',
    quantity: '5',
    amount: eur('700.00'),
    on: '2026-06-01',
  })
  assert.equal(refusal, 'account_closed')
  assert.deepEqual(await act.readOperations(), [])
  assert.deepEqual(await act.readAccount('CTO ancien'), {
    balance: eur('1000.00'),
    closed: true,
    closedOn: '2026-06-15',
  })
})
