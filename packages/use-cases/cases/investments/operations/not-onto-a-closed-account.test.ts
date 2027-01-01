import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A closed account takes nothing more: an operation does not move onto it either.
useCase('investments.operation.not-onto-a-closed-account', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('6000.00'), openedOn: '2026-05-01' })
  await arrange.createInvestmentAccount({
    name: 'CTO ancien',
    opening: eur('5500.00'),
    openedOn: '2026-05-01',
  })
  await arrange.followInstrument({ query: 'amundi world', ticker: 'WRLD.PA', as: 'Amundi World' })
  const purchase = { type: 'buy', asset: 'Amundi World', on: '2026-06-01' } as const
  await arrange.recordOperation({ ...purchase, account: 'PEA', quantity: '10', amount: eur('5000.00') })
  await arrange.closeAccount('CTO ancien')
  assert.equal(await act.proposeCorrection(purchase, { account: 'CTO ancien' }), 'account_closed')
  assert.deepEqual((await act.readAccount('CTO ancien')).balance, eur('5500.00'))
  assert.deepEqual(await act.readAccountBalance('PEA'), eur('1000.00'))
})
