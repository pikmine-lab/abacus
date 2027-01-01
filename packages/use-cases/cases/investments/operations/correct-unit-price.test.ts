import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Corrected by the price of one unit, an operation is worth that price times the
// quantity it has, to the nearest cent: 51.957 here.
useCase(
  'investments.operation.correct-unit-price',
  async ({ arrange, act }) => {
    await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('100.00'), openedOn: '2026-05-01' })
    await arrange.followUnquotedAsset({ name: 'SCPI Rivage', nature: 'real_estate' })
    const purchase = { type: 'buy', asset: 'SCPI Rivage', on: '2026-06-01' } as const
    await arrange.recordOperation({ ...purchase, account: 'PEA', quantity: '2.3', amount: eur('50.00') })
    await act.correctOperation(purchase, { unitPrice: eur('22.59') })
    assert.deepEqual(await act.readOperations(), [{ ...purchase, quantity: '2.3', amount: eur('51.96') }])
  },
  { gesture: 'operation.correct-unit-price' },
)
