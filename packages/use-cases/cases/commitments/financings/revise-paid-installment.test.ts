import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

useCase('commitments.financing.revise-paid-installment', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createFinancing({
    label: 'Canapé',
    creditor: 'Meubles Martin',
    account: 'Compte courant',
    total: eur('300.00'),
    instalments: 3,
    firstDueOn: '2026-04-05',
  })
  await arrange.confirmOccurrence('Canapé')
  await arrange.confirmOccurrence('Canapé')
  // The first one paid was 80, and the second never was owed.
  const plan = [
    { dueOn: '2026-04-05', amount: eur('80.00') },
    { dueOn: '2026-06-05', amount: eur('100.00') },
  ]
  await act.reviseSchedule({ financing: 'Canapé', plan })
  assert.deepEqual(await act.readSchedule('Canapé'), plan)
  assert.deepEqual(await act.readMovements({}), [
    { on: '2026-04-05', counterparty: 'Meubles Martin', amount: eur('80.00') },
  ])
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('920.00'))
  assert.deepEqual((await act.readCommitment('Canapé')).remainingDue, eur('100.00'))
})
