import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// An average cost is the history of one account's purchases: the same asset held
// on two accounts is two holdings, and neither takes the cost of the other.
useCase('investments.portfolio.two-accounts', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('2000.00'), openedOn: '2026-05-01' })
  await arrange.createInvestmentAccount({ name: 'CTO', opening: eur('2000.00'), openedOn: '2026-05-01' })
  await arrange.followInstrument({ query: 'acme', ticker: 'ACME', as: 'Acme' })
  await arrange.recordOperation({
    account: 'PEA',
    type: 'buy',
    asset: 'Acme',
    quantity: '10',
    amount: eur('1400.00'),
    on: '2026-06-01',
  })
  await arrange.recordOperation({
    account: 'CTO',
    type: 'buy',
    asset: 'Acme',
    quantity: '5',
    amount: eur('800.00'),
    on: '2026-06-02',
  })
  // Each interface has its own order between accounts.
  const positions = (await act.readPositions()).sort((a, b) => a.account!.localeCompare(b.account!))
  assert.deepEqual(positions, [
    {
      asset: 'Acme',
      account: 'CTO',
      quantity: '5',
      averageCost: eur('160.00'),
      price: eur('154.80'),
      value: eur('774.00'),
      gain: eur('-26.00'),
    },
    {
      asset: 'Acme',
      account: 'PEA',
      quantity: '10',
      averageCost: eur('140.00'),
      price: eur('154.80'),
      value: eur('1548.00'),
      gain: eur('148.00'),
    },
  ])
})
