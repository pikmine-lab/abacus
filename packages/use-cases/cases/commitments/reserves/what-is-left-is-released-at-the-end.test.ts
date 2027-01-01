import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// While a subscription runs, what was given for it is no income. The day it
// ends, what nothing drew becomes one.
useCase('commitments.reserve.what-is-left-is-released-at-the-end', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createSubscription({
    label: 'Salle de sport',
    payee: 'Forme et Cie',
    account: 'Compte courant',
    amount: eur('20.00'),
    firstDueOn: '2026-05-05',
  })
  await arrange.receiveForCommitment({
    commitment: 'Salle de sport',
    account: 'Compte courant',
    payer: 'Famille Durand',
    amount: eur('50.00'),
    on: '2026-05-01',
  })
  await arrange.confirmOccurrence('Salle de sport')
  const incomes = (month: string) => act.readFlows({ kind: 'income', by: 'actor', month })
  assert.deepEqual(await incomes('2026-05'), [])
  assert.deepEqual(await incomes('2026-06'), [])

  await act.endCommitment('Salle de sport', '2026-06-04')
  assert.deepEqual(await incomes('2026-05'), [])
  assert.deepEqual(await incomes('2026-06'), [{ label: 'Famille Durand', amount: eur('30.00') }])
  assert.deepEqual(await act.readNetSpent({ payee: 'Forme et Cie', month: '2026-05' }), eur('0.00'))
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('1030.00'))
})
