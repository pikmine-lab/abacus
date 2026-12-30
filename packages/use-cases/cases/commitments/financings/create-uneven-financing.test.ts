import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

useCase('commitments.financing.create-uneven', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  const plan = [
    { dueOn: '2026-03-10', amount: eur('200.00') },
    { dueOn: '2026-04-02', amount: eur('150.00') },
    { dueOn: '2026-05-20', amount: eur('100.00') },
    { dueOn: '2026-06-12', amount: eur('50.00') },
  ]
  await act.createFinancing({
    label: 'Cuisine',
    creditor: 'Meubles Martin',
    account: 'Compte courant',
    total: eur('500.00'),
    instalments: 4,
    firstDueOn: '2026-03-10',
    plan,
  })
  assert.deepEqual(await act.readSchedule('Cuisine'), plan)
  for (const _line of plan) await act.confirmOccurrence('Cuisine')
  assert.deepEqual(
    await act.readMovements({ sort: 'date', direction: 'asc' }),
    plan.map(({ dueOn, amount }) => ({ on: dueOn, counterparty: 'Meubles Martin', amount })),
  )
  assert.equal(await act.readCommitmentEnd('Cuisine'), '2026-06-12')
})
