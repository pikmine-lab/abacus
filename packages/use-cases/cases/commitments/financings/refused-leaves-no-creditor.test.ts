import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// The lines of the contract do not add up to its total: the financing is
// refused, and whom it was to pay, nobody known yet, is not kept either.
useCase('commitments.financing.refused-leaves-no-creditor', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  const finance = (last: string) =>
    act.createFinancing({
      label: 'Canapé',
      creditor: 'Meubles Martin',
      account: 'Compte courant',
      total: eur('900.00'),
      instalments: 2,
      firstDueOn: '2026-07-01',
      plan: [
        { dueOn: '2026-07-01', amount: eur('500.00') },
        { dueOn: '2026-08-01', amount: eur(last) },
      ],
    })

  await assert.rejects(finance('300.00'))
  assert.deepEqual(await act.readActors(), [])
  assert.deepEqual(await act.readRunningCommitments(), [])

  await finance('400.00')
  assert.deepEqual(
    (await act.readActors()).map(({ name }) => name),
    ['Meubles Martin'],
  )
})
