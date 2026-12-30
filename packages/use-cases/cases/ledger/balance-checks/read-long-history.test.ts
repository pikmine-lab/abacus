import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// One check a day, more than a page of the history holds: the oldest ones are
// still within reach.
useCase('ledger.balance-check.read-long-history', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  const days = Array.from({ length: 101 }, (_, n) =>
    new Date(Date.UTC(2026, 5, 15 - n)).toISOString().slice(0, 10),
  )
  for (const on of days.toReversed())
    await arrange.recordBalanceCheck({ account: 'Compte courant', balance: eur('1000.00'), on })

  assert.deepEqual(
    (await act.readBalanceChecks('Compte courant')).map(({ on }) => on),
    days,
  )
})
