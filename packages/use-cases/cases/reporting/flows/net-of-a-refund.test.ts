import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// What came back is taken off the month of the expense, whenever it came, and
// what is still awaited off none: the list and the analysis say the same.
useCase('reporting.flows.net-of-a-refund', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  for (const on of ['2026-04-10', '2026-05-10', '2026-06-10'])
    await arrange.declareSharedExpense({
      account: 'Compte courant',
      amount: eur('90.00'),
      payee: 'Le Zinc',
      on,
      shares: [{ debtor: 'Alex', amount: eur('30.00') }],
    })
  const dinner = (on: string) => ({ counterparty: 'Le Zinc', on })
  const spent = (month: string) => act.readFlows({ kind: 'expense', by: 'actor', month })
  const back = { debtor: 'Alex', on: '2026-06-12' }
  await arrange.refundShare({ ...back, expense: dinner('2026-04-10'), amount: eur('30.00') })
  await arrange.refundShare({ ...back, expense: dinner('2026-05-10'), amount: eur('10.00') })
  await arrange.writeOffShare({ expense: dinner('2026-05-10'), debtor: 'Alex' })

  assert.deepEqual(await act.readListedReturns(dinner('2026-04-10')), { refunded: eur('30.00') })
  assert.deepEqual(await spent('2026-04'), [{ label: 'Le Zinc', amount: eur('60.00') }])
  assert.deepEqual(await act.readListedReturns(dinner('2026-05-10')), { refunded: eur('10.00') })
  assert.deepEqual(await spent('2026-05'), [{ label: 'Le Zinc', amount: eur('80.00') }])
  assert.deepEqual(await act.readListedReturns(dinner('2026-06-10')), {})
  assert.deepEqual(await spent('2026-06'), [{ label: 'Le Zinc', amount: eur('90.00') }])
  // Nor does a refund count as an income of the month it came in.
  assert.deepEqual(await act.readFlows({ kind: 'income', by: 'actor', month: '2026-06' }), [])
})
