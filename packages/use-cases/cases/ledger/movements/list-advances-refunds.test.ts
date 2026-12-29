import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// The refunds received, whatever became of the advance they pay back, each on
// the day the money came back; an ordinary income is not one.
useCase('ledger.movement.list-advances-refunds', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  // Alex paid back, Sam never will: nobody owes any more, and it came back short.
  await arrange.declareSharedExpense({
    account: 'Compte courant',
    amount: eur('90.00'),
    payee: 'Le Zinc',
    on: '2026-05-04',
    shares: [
      { debtor: 'Alex', amount: eur('30.00') },
      { debtor: 'Sam', amount: eur('20.00') },
    ],
  })
  await arrange.refundShare({
    expense: { counterparty: 'Le Zinc', on: '2026-05-04' },
    debtor: 'Alex',
    amount: eur('30.00'),
    on: '2026-05-06',
  })
  await arrange.writeOffShare({ expense: { counterparty: 'Le Zinc', on: '2026-05-04' }, debtor: 'Sam' })
  // Everything came back.
  await arrange.declareSharedExpense({
    account: 'Compte courant',
    amount: eur('40.00'),
    payee: 'Cinéma Rex',
    on: '2026-05-11',
    shares: [{ debtor: 'Alex', amount: eur('20.00') }],
  })
  await arrange.refundShare({
    expense: { counterparty: 'Cinéma Rex', on: '2026-05-11' },
    debtor: 'Alex',
    amount: eur('20.00'),
    on: '2026-05-13',
  })
  // One paid back, the other still owes.
  await arrange.declareSharedExpense({
    account: 'Compte courant',
    amount: eur('60.00'),
    payee: 'Traiteur',
    on: '2026-05-18',
    shares: [
      { debtor: 'Alex', amount: eur('20.00') },
      { debtor: 'Sam', amount: eur('25.00') },
    ],
  })
  await arrange.refundShare({
    expense: { counterparty: 'Traiteur', on: '2026-05-18' },
    debtor: 'Alex',
    amount: eur('20.00'),
    on: '2026-05-20',
  })
  // One written off, the other still owes.
  await arrange.declareSharedExpense({
    account: 'Compte courant',
    amount: eur('50.00'),
    payee: 'Billetterie',
    on: '2026-05-21',
    shares: [
      { debtor: 'Alex', amount: eur('10.00') },
      { debtor: 'Sam', amount: eur('15.00') },
    ],
  })
  await arrange.writeOffShare({ expense: { counterparty: 'Billetterie', on: '2026-05-21' }, debtor: 'Alex' })
  // Neither an advance nor a refund.
  await arrange.declareExpense({
    account: 'Compte courant',
    amount: eur('15.00'),
    payee: 'Librairie',
    on: '2026-05-25',
  })
  await arrange.declareIncome({
    account: 'Compte courant',
    amount: eur('1000.00'),
    payer: 'Employeur',
    on: '2026-05-28',
  })

  assert.deepEqual(await act.readMovements({ advances: 'refunds' }), [
    { on: '2026-05-20', counterparty: 'Alex', amount: eur('20.00') },
    { on: '2026-05-13', counterparty: 'Alex', amount: eur('20.00') },
    { on: '2026-05-06', counterparty: 'Alex', amount: eur('30.00') },
  ])
})
