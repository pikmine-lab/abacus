import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

useCase('commitments.occurrence.undo-confirmation', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createFinancing({
    label: 'Canapé',
    creditor: 'Meubles Martin',
    account: 'Compte courant',
    total: eur('900.00'),
    instalments: 3,
    firstDueOn: '2026-06-05',
  })
  await arrange.confirmOccurrence('Canapé')
  await act.deleteMovement({ counterparty: 'Meubles Martin', on: '2026-06-05' })
  assert.deepEqual((await act.readCommitment('Canapé')).remainingDue, eur('900.00'))
  // The instalment is due again.
  await act.confirmOccurrence('Canapé')
  assert.deepEqual((await act.readCommitment('Canapé')).remainingDue, eur('600.00'))
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('700.00'))
})
