import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// The list is ordered, then cut: the biggest operation is the oldest here, and
// the one left out of thirty is the smallest.
useCase('investments.operation.biggest-first', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'CTO', opening: eur('1000.00'), openedOn: '2026-04-01' })
  const day = (date: number) => `2026-05-${String(date).padStart(2, '0')}`
  const fee = (date: number, amount: number) => ({
    type: 'fee' as const,
    amount: eur(amount.toFixed(2)),
    on: day(date),
  })
  const biggest = fee(1, 50)
  // One euro on the 2nd, two on the 3rd, up to thirty on the 31st.
  const others = Array.from({ length: 30 }, (_, index) => fee(index + 2, index + 1))
  for (const operation of [biggest, ...others])
    await arrange.recordOperation({ account: 'CTO', ...operation })

  assert.deepEqual(await act.readOperations({ sort: 'amount', limit: 30 }), [
    biggest,
    ...others.slice(1).reverse(),
  ])
})
