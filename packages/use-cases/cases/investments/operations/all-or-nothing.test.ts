import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Several operations declared as one are one event: the one refused takes the others with it.
useCase(
  'investments.operation.all-or-nothing',
  async ({ arrange, act }) => {
    await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('6000.00'), openedOn: '2026-05-01' })
    await arrange.followInstrument({ query: 'amundi world', ticker: 'WRLD.PA', as: 'Amundi World' })
    const trade = { account: 'PEA', asset: 'Amundi World' }
    const purchase = {
      ...trade,
      type: 'buy',
      quantity: '10',
      amount: eur('5000.00'),
      on: '2026-06-01',
    } as const
    const sale = { ...trade, type: 'sell', amount: eur('2080.00'), on: '2026-06-10' } as const
    assert.equal(await act.proposeOperations([purchase, { ...sale, quantity: '10.5' }]), 'oversold')
    assert.deepEqual(await act.readOperations(), [])
    assert.deepEqual(await act.readInvestmentAccounts(), [
      { account: 'PEA', cash: eur('6000.00'), value: eur('6000.00') },
    ])
    assert.equal(await act.proposeOperations([purchase, { ...sale, quantity: '4' }]), null)
    assert.equal((await act.readOperations()).length, 2)
  },
  { gesture: 'operation.record-several' },
)
