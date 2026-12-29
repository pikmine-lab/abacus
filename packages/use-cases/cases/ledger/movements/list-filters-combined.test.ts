import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// The filters narrow each other: the advances still awaited, of one activity, at
// one place. Each other movement fails exactly one of the three.
useCase('ledger.movement.list-filters-combined', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createActivity({ name: 'Conseil', startedOn: '2026-01-01' })
  await arrange.createActor('Café des Arts')
  await arrange.editActor({ actor: 'Café des Arts', activity: 'Conseil' })
  await arrange.createActor('Imprimeur')
  await arrange.editActor({ actor: 'Imprimeur', activity: 'Conseil' })
  await arrange.declareSharedExpense({
    account: 'Compte courant',
    amount: eur('50.00'),
    payee: 'Café des Arts',
    on: '2026-05-04',
    shares: [{ debtor: 'Alex', amount: eur('25.00') }],
  })
  // Back in full.
  await arrange.declareSharedExpense({
    account: 'Compte courant',
    amount: eur('30.00'),
    payee: 'Café des Arts',
    on: '2026-05-05',
    shares: [{ debtor: 'Alex', amount: eur('15.00') }],
  })
  await arrange.refundShare({
    expense: { counterparty: 'Café des Arts', on: '2026-05-05' },
    debtor: 'Alex',
    amount: eur('15.00'),
    on: '2026-05-06',
  })
  // Of no activity.
  await arrange.declareSharedExpense({
    account: 'Compte courant',
    amount: eur('40.00'),
    payee: 'Café du Port',
    on: '2026-05-07',
    shares: [{ debtor: 'Alex', amount: eur('20.00') }],
  })
  // Elsewhere.
  await arrange.declareSharedExpense({
    account: 'Compte courant',
    amount: eur('60.00'),
    payee: 'Imprimeur',
    on: '2026-05-08',
    shares: [{ debtor: 'Alex', amount: eur('30.00') }],
  })

  assert.deepEqual(await act.readMovements({ activity: 'Conseil', advances: 'open', search: 'cafe' }), [
    { on: '2026-05-04', counterparty: 'Café des Arts', amount: eur('50.00') },
  ])
})
