import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A purchase paid in instalments is one purchase: money given for it covers the
// instalments already paid too, whenever it came.
useCase('commitments.reserve.financing-draws-on-all-of-it', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createFinancing({
    label: 'Canapé',
    creditor: 'Meubles Martin',
    account: 'Compte courant',
    total: eur('240.00'),
    instalments: 4,
    firstDueOn: '2026-04-05',
  })
  await arrange.confirmOccurrence('Canapé')
  await arrange.confirmOccurrence('Canapé')
  const net = (month: string) => act.readNetSpent({ payee: 'Meubles Martin', month })
  assert.deepEqual(await net('2026-04'), eur('60.00'))

  await act.receiveForCommitment({
    commitment: 'Canapé',
    account: 'Compte courant',
    payer: 'Famille Durand',
    amount: eur('150.00'),
    on: '2026-06-01',
  })
  assert.deepEqual((await act.readCommitment('Canapé')).reserveLeft, eur('30.00'))
  assert.deepEqual(await net('2026-04'), eur('0.00'))
  assert.deepEqual(await net('2026-05'), eur('0.00'))

  await act.confirmOccurrence('Canapé')
  assert.deepEqual((await act.readCommitment('Canapé')).reserveLeft, eur('0.00'))
  assert.deepEqual(await net('2026-06'), eur('30.00'))
})
