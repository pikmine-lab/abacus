import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const SCRIPT = readFileSync(new URL('../../../migrations/0038_ledger_checks.sql', import.meta.url), 'utf8')

/** What 0038 removes, put back on the database of the package, which is already past it. */
const CHECKS = [
  ['account', 'account_behavior_check', "behavior in ('payment', 'savings', 'investment')"],
  ['card', 'card_debit_mode_check', "debit_mode in ('immediate', 'deferred')"],
  ['movement', 'movement_amount_check', 'amount > 0'],
  ['movement', 'movement_original_amount_check', 'original_amount > 0'],
] as const

const withoutChecks = () =>
  inTransaction(async (tx) => {
    // A constraint that is not there is named otherwise.
    await tx`set local client_min_messages = warning`
    for (const [table, name] of CHECKS)
      await tx.unsafe(`alter table ledger.${table} drop constraint if exists ${name}`)
  })

const checksLeft = async () =>
  (
    await db()<{ conname: string }[]>`
      select conname from pg_constraint
      where contype = 'c' and connamespace = 'ledger'::regnamespace order by conname
    `
  ).map(({ conname }) => conname)

before(async () => {
  await withoutChecks()
  for (const [table, name, rule] of CHECKS)
    await db().unsafe(`alter table ledger.${table} add constraint ${name} check (${rule})`)
})
after(async () => {
  await withoutChecks()
  await closeDb()
})

test('the four checks go, and a page that holds one table and asks for another goes through', {
  timeout: 30_000,
}, async () => {
  assert.deepEqual(
    await checksLeft(),
    CHECKS.map(([, name]) => name),
  )
  const holds = Promise.withResolvers<void>()
  const page = inTransaction(async (tx) => {
    await tx`select id from ledger.card`
    holds.resolve()
    // The migration has locked movement and now waits for card, which this page holds.
    for (let waits = false; !waits; )
      [{ waits } = { waits: false }] = await db()<{ waits: boolean }[]>`
        select exists (
          select from pg_locks
          where relation = 'ledger.card'::regclass and mode = 'AccessExclusiveLock' and not granted
        ) as waits
      `
    return (await tx`select id from ledger.movement`).length
  })
  await holds.promise
  const migration = inTransaction((tx) => tx.unsafe(SCRIPT).simple())

  assert.equal((await Promise.all([page, migration]))[0], 0)
  assert.deepEqual(await checksLeft(), [])
})
