import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// What an activity earned and spent, without another's nor what has none.
useCase('ledger.movement.list-by-activity', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createAccount({ name: 'Livret', opening: eur('1000.00') })
  await arrange.createActivity({ name: 'Conseil', startedOn: '2026-01-01' })
  await arrange.createActivity({ name: 'Chorale', kind: 'personal' })
  await arrange.createActor('Atelier Durand')
  await arrange.editActor({ actor: 'Atelier Durand', activity: 'Conseil' })
  await arrange.createActor('Hébergeur')
  await arrange.editActor({ actor: 'Hébergeur', activity: 'Conseil' })
  await arrange.createActor('Partitions')
  await arrange.editActor({ actor: 'Partitions', activity: 'Chorale' })
  await arrange.declareIncome({
    account: 'Compte courant',
    amount: eur('800.00'),
    payer: 'Atelier Durand',
    on: '2026-05-04',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('20.00'),
    payee: 'Hébergeur',
    on: '2026-05-06',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('35.00'),
    payee: 'Partitions',
    on: '2026-05-08',
  })
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('12.00'),
    payee: 'Boulangerie',
    on: '2026-05-11',
  })
  await arrange.declareTransfer({
    from: 'Compte courant',
    to: 'Livret',
    amount: eur('100.00'),
    on: '2026-05-13',
  })

  assert.deepEqual(await act.readMovements({ activity: 'Conseil' }), [
    { on: '2026-05-06', counterparty: 'Hébergeur', amount: eur('20.00') },
    { on: '2026-05-04', counterparty: 'Atelier Durand', amount: eur('800.00') },
  ])
})
