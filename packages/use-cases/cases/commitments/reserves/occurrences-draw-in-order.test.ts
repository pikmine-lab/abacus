import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Money given ahead pays the occurrences one after the other, each whole while
// it lasts: the one it runs out on is paid in part, the next one not at all.
useCase('commitments.reserve.occurrences-draw-in-order', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createSubscription({
    label: 'Salle de sport',
    payee: 'Forme et Cie',
    account: 'Compte courant',
    amount: eur('20.00'),
    firstDueOn: '2026-03-05',
  })
  await arrange.receiveForCommitment({
    commitment: 'Salle de sport',
    account: 'Compte courant',
    payer: 'Famille Durand',
    amount: eur('50.00'),
    on: '2026-03-01',
  })
  const reserveLeft = async () => (await act.readCommitment('Salle de sport')).reserveLeft
  const net = (month: string) => act.readNetSpent({ payee: 'Forme et Cie', month })

  await act.confirmOccurrence('Salle de sport')
  assert.deepEqual(await reserveLeft(), eur('30.00'))
  await act.confirmOccurrence('Salle de sport')
  assert.deepEqual(await reserveLeft(), eur('10.00'))
  await arrange.confirmOccurrence('Salle de sport')
  await arrange.confirmOccurrence('Salle de sport')
  assert.deepEqual(await reserveLeft(), eur('0.00'))

  assert.deepEqual(await net('2026-03'), eur('0.00'))
  assert.deepEqual(await net('2026-04'), eur('0.00'))
  assert.deepEqual(await net('2026-05'), eur('10.00'))
  assert.deepEqual(await net('2026-06'), eur('20.00'))
})
