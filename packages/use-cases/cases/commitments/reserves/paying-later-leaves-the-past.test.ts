import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// Money given for a purchase goes to its instalments in the order they were
// paid, whichever the contract writes first: a payment only takes what the ones
// before it left, and the net of a month already paid never moves again.
useCase('commitments.reserve.paying-later-leaves-the-past', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createFinancing({
    label: 'Canapé',
    creditor: 'Meubles Martin',
    account: 'Compte courant',
    total: eur('180.00'),
    instalments: 3,
    firstDueOn: '2026-05-05',
    plan: [
      { dueOn: '2026-05-05', amount: eur('60.00') },
      { dueOn: '2026-04-05', amount: eur('60.00') },
      { dueOn: '2026-06-05', amount: eur('60.00') },
    ],
  })
  await arrange.receiveForCommitment({
    commitment: 'Canapé',
    account: 'Compte courant',
    payer: 'Famille Durand',
    amount: eur('70.00'),
    on: '2026-04-01',
  })
  const net = async () => ({
    april: await act.readNetSpent({ payee: 'Meubles Martin', month: '2026-04' }),
    may: await act.readNetSpent({ payee: 'Meubles Martin', month: '2026-05' }),
  })
  const drawn = (on: string) => act.readListedReturns({ counterparty: 'Meubles Martin', on })

  await act.confirmOccurrence('Canapé')
  assert.deepEqual(await drawn('2026-04-05'), { drawn: eur('60.00') })
  assert.deepEqual(await act.readNetSpent({ payee: 'Meubles Martin', month: '2026-04' }), eur('0.00'))

  await act.confirmOccurrence('Canapé')
  assert.deepEqual(await drawn('2026-04-05'), { drawn: eur('60.00') })
  assert.deepEqual(await drawn('2026-05-05'), { drawn: eur('10.00') })
  assert.deepEqual(await net(), { april: eur('0.00'), may: eur('50.00') })

  await act.confirmOccurrence('Canapé')
  assert.deepEqual(await drawn('2026-06-05'), {})
  assert.deepEqual(await net(), { april: eur('0.00'), may: eur('50.00') })
  assert.deepEqual(await act.readNetSpent({ payee: 'Meubles Martin', month: '2026-06' }), eur('60.00'))
})
