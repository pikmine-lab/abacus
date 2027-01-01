import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A subscription is paid month by month: money that comes after a month has been
// paid covers the next ones, and leaves that month as it was.
useCase('commitments.reserve.late-top-up-covers-no-past-month', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createSubscription({
    label: 'Salle de sport',
    payee: 'Forme et Cie',
    account: 'Compte courant',
    amount: eur('20.00'),
    firstDueOn: '2026-04-05',
  })
  await arrange.confirmOccurrence('Salle de sport')
  await arrange.confirmOccurrence('Salle de sport')
  await act.receiveForCommitment({
    commitment: 'Salle de sport',
    account: 'Compte courant',
    payer: 'Famille Durand',
    amount: eur('50.00'),
    on: '2026-06-01',
  })
  assert.deepEqual((await act.readCommitment('Salle de sport')).reserveLeft, eur('50.00'))

  await act.confirmOccurrence('Salle de sport')
  assert.deepEqual((await act.readCommitment('Salle de sport')).reserveLeft, eur('30.00'))
  const net = (month: string) => act.readNetSpent({ payee: 'Forme et Cie', month })
  assert.deepEqual(await net('2026-04'), eur('20.00'))
  assert.deepEqual(await net('2026-05'), eur('20.00'))
  assert.deepEqual(await net('2026-06'), eur('0.00'))
})
