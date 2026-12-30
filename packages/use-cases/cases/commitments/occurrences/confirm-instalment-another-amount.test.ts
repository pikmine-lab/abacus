import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

useCase('commitments.occurrence.confirm-instalment-another-amount', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('2000.00') })
  await arrange.createFinancing({
    label: 'Canapé',
    creditor: 'Meubles Martin',
    account: 'Compte courant',
    total: eur('900.00'),
    instalments: 3,
    firstDueOn: '2026-06-01',
  })
  await act.confirmOccurrence('Canapé', { amount: eur('250.00') })
  // The plan keeps what was paid, and what is still owed follows it.
  assert.deepEqual(await act.readSchedule('Canapé'), [
    { dueOn: '2026-06-01', amount: eur('250.00') },
    { dueOn: '2026-07-01', amount: eur('300.00') },
    { dueOn: '2026-08-01', amount: eur('300.00') },
  ])
  assert.deepEqual((await act.readCommitment('Canapé')).remainingDue, eur('600.00'))
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('1750.00'))
})
