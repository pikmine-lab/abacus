import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// What an occurrence drew from money given ahead is taken off its own month:
// the list and the analysis say the same, month after month.
useCase('reporting.flows.net-of-a-reserve', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createSubscription({
    label: 'Salle de sport',
    payee: 'Forme et Cie',
    account: 'Compte courant',
    amount: eur('30.00'),
    firstDueOn: '2026-04-05',
  })
  await arrange.receiveForCommitment({
    commitment: 'Salle de sport',
    account: 'Compte courant',
    payer: 'Famille Durand',
    amount: eur('50.00'),
    on: '2026-04-01',
  })
  for (let month = 0; month < 3; month++) await arrange.confirmOccurrence('Salle de sport')
  const drawn = (on: string) => act.readListedReturns({ counterparty: 'Forme et Cie', on })
  const net = (month: string) => act.readNetSpent({ payee: 'Forme et Cie', month })

  assert.deepEqual(await drawn('2026-04-05'), { drawn: eur('30.00') })
  assert.deepEqual(await net('2026-04'), eur('0.00'))
  assert.deepEqual(await drawn('2026-05-05'), { drawn: eur('20.00') })
  assert.deepEqual(await net('2026-05'), eur('10.00'))
  assert.deepEqual(await drawn('2026-06-05'), {})
  assert.deepEqual(await net('2026-06'), eur('30.00'))
})
