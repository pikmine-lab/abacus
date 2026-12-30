import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// One expense a day, more than the list gives at once. One more, declared
// between two readings, comes first: it neither pushes a line already read into
// what follows, nor hides one.
useCase('ledger.movement.list-second-page', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  const spend = (on: string) =>
    arrange.declareExpense({ account: 'Compte courant', amount: eur('4.00'), payee: 'Boulangerie', on })
  const days = Array.from({ length: 101 }, (_, n) =>
    new Date(Date.UTC(2026, 5, 14 - n)).toISOString().slice(0, 10),
  )
  for (const on of days.toReversed()) await spend(on)

  const first = await act.readFirstMovements({})
  assert.ok(first.length < days.length, 'the list came whole: nothing follows to read')
  await spend('2026-06-15')
  const second = await act.readNextMovements()
  assert.deepEqual(
    [...first, ...second].map(({ on }) => on),
    days,
  )
  assert.deepEqual(await act.readNextMovements(), [])

  assert.deepEqual(
    (await act.readMovements({})).map(({ on }) => on),
    ['2026-06-15', ...days],
  )
})
