import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

useCase('commitments.occurrence.confirm-ahead', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createSubscription({
    label: 'Box',
    payee: 'Fibre et Cie',
    account: 'Compte courant',
    amount: eur('30.00'),
    firstDueOn: '2026-07-05',
  })
  await act.confirmOccurrence('Box', { on: '2026-06-14' })
  assert.equal((await act.readCommitment('Box')).nextDueOn, '2026-08-05')
  // Paid in June, it is about July.
  const july = { from: '2026-07-01', to: '2026-07-31' }
  assert.deepEqual(await act.readMovements({ ...july, reading: 'accrual' }), [
    { on: '2026-06-14', counterparty: 'Fibre et Cie', amount: eur('30.00') },
  ])
  assert.deepEqual(await act.readMovements({ ...july, reading: 'cash' }), [])
})
