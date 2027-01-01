import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// An operation declared on the wrong account moves with what it bought and what it paid.
useCase('investments.operation.move-to-another-account', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('6000.00'), openedOn: '2026-05-01' })
  await arrange.createInvestmentAccount({ name: 'CTO', opening: eur('5500.00'), openedOn: '2026-05-01' })
  await arrange.followInstrument({ query: 'amundi world', ticker: 'WRLD.PA', as: 'Amundi World' })
  const purchase = { type: 'buy', asset: 'Amundi World', on: '2026-06-01' } as const
  await arrange.recordOperation({ ...purchase, account: 'PEA', quantity: '10', amount: eur('5000.00') })
  await act.correctOperation(purchase, { account: 'CTO' })
  const accounts = await act.readInvestmentAccounts()
  assert.deepEqual(
    accounts.sort((a, b) => a.account.localeCompare(b.account)),
    [
      { account: 'CTO', cash: eur('500.00'), value: eur('5700.00') },
      { account: 'PEA', cash: eur('6000.00'), value: eur('6000.00') },
    ],
  )
  assert.deepEqual(await act.readOperations(), [{ ...purchase, quantity: '10', amount: eur('5000.00') }])
})
