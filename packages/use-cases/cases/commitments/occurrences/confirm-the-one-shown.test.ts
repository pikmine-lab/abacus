import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A contract that writes a later installment first: what is offered, confirmed
// and paid is the oldest one due, whatever its place in the schedule.
useCase('commitments.occurrence.confirm-the-one-shown', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createFinancing({
    label: 'Cuisine',
    creditor: 'Meubles Martin',
    account: 'Compte courant',
    total: eur('500.00'),
    instalments: 3,
    firstDueOn: '2026-06-10',
    plan: [
      { dueOn: '2026-06-10', amount: eur('100.00') },
      { dueOn: '2026-05-10', amount: eur('250.00') },
      { dueOn: '2026-07-10', amount: eur('150.00') },
    ],
  })
  const paid = () => act.readMovements({ from: '2026-05-01', to: '2026-06-30' })
  const may = { on: '2026-05-10', counterparty: 'Meubles Martin', amount: eur('250.00') }
  const june = { on: '2026-06-10', counterparty: 'Meubles Martin', amount: eur('100.00') }

  await act.confirmOccurrence('Cuisine')
  assert.deepEqual(await paid(), [may])
  assert.deepEqual((await act.readCommitment('Cuisine')).remainingDue, eur('250.00'))

  await act.confirmOccurrence('Cuisine')
  assert.deepEqual(await paid(), [june, may])
  assert.equal((await act.readCommitment('Cuisine')).nextDueOn, '2026-07-10')
})
