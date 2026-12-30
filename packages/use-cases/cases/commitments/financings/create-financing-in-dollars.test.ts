import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

const usd = (amount: string) => ({ amount, currency: 'USD' })

useCase('commitments.financing.create-in-dollars', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await act.createFinancing({
    label: 'Ordinateur',
    creditor: 'Cloud Nine',
    account: 'Compte courant',
    total: usd('300.00'),
    instalments: 3,
    firstDueOn: '2026-06-05',
  })
  assert.deepEqual(await act.readSchedule('Ordinateur'), [
    { dueOn: '2026-06-05', amount: usd('100.00') },
    { dueOn: '2026-07-05', amount: usd('100.00') },
    { dueOn: '2026-08-05', amount: usd('100.00') },
  ])
  await act.confirmOccurrence('Ordinateur')
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('914.00'))
  const read = await act.readCommitment('Ordinateur')
  assert.deepEqual([read.amount, read.remainingDue], [usd('100.00'), usd('200.00')])
})
