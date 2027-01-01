import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// The reserve comes after everything else: it pays a whole occurrence while the
// share someone owes of it is awaited, and takes that part back once it lands.
useCase('commitments.reserve.refund-frees-the-reserve', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createSubscription({
    label: 'Salle de sport',
    payee: 'Forme et Cie',
    account: 'Compte courant',
    amount: eur('40.00'),
    firstDueOn: '2026-06-05',
  })
  await arrange.correctCommitment({
    commitment: 'Salle de sport',
    shares: [{ debtor: 'Alex', amount: eur('15.00') }],
  })
  await arrange.receiveForCommitment({
    commitment: 'Salle de sport',
    account: 'Compte courant',
    payer: 'Famille Durand',
    amount: eur('100.00'),
    on: '2026-06-01',
  })
  await arrange.confirmOccurrence('Salle de sport')
  const occurrence = { counterparty: 'Forme et Cie', on: '2026-06-05' }
  const reserveLeft = async () => (await act.readCommitment('Salle de sport')).reserveLeft
  const net = (month: string) => act.readNetSpent({ payee: 'Forme et Cie', month })
  assert.deepEqual(await act.readListedReturns(occurrence), { drawn: eur('40.00') })
  assert.deepEqual(await reserveLeft(), eur('60.00'))
  assert.deepEqual(await net('2026-06'), eur('0.00'))

  await act.refundShare({ expense: occurrence, debtor: 'Alex', amount: eur('15.00'), on: '2026-06-10' })
  assert.deepEqual(await act.readListedReturns(occurrence), { refunded: eur('15.00'), drawn: eur('25.00') })
  assert.deepEqual(await reserveLeft(), eur('75.00'))
  assert.deepEqual(await net('2026-06'), eur('0.00'))
})
