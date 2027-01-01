import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// The money was not for the subscription after all: it stays on the account and
// counts as an income, and the occurrence it had paid costs its whole price.
useCase('commitments.reserve.unlink-from-a-commitment', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createSubscription({
    label: 'Salle de sport',
    payee: 'Forme et Cie',
    account: 'Compte courant',
    amount: eur('20.00'),
    firstDueOn: '2026-06-05',
  })
  await arrange.receiveForCommitment({
    commitment: 'Salle de sport',
    account: 'Compte courant',
    payer: 'Famille Durand',
    amount: eur('50.00'),
    on: '2026-06-01',
  })
  await arrange.confirmOccurrence('Salle de sport')
  const income = { counterparty: 'Famille Durand', on: '2026-06-01' }
  const occurrence = { counterparty: 'Forme et Cie', on: '2026-06-05' }
  assert.deepEqual(await act.readMovementLinks(income), { commitment: 'Salle de sport' })
  assert.deepEqual(await act.readListedReturns(occurrence), { drawn: eur('20.00') })

  await act.unlinkFromCommitment(income)
  assert.deepEqual(await act.readMovementLinks(income), {})
  assert.deepEqual(await act.readListedReturns(occurrence), {})
  assert.equal((await act.readCommitment('Salle de sport')).reserveLeft, undefined)
  assert.deepEqual(await act.readNetSpent({ payee: 'Forme et Cie', month: '2026-06' }), eur('20.00'))
  assert.deepEqual(await act.readFlows({ kind: 'income', by: 'actor', month: '2026-06' }), [
    { label: 'Famille Durand', amount: eur('50.00') },
  ])
  assert.deepEqual(await act.readAccountBalance('Compte courant'), eur('1030.00'))
})
