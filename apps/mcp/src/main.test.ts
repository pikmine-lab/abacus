import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { closeDb, db } from '@abacus/core/db'
import { assertTestDatabase } from '@abacus/test-harness/database'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const PERSON = 'main-person'

async function empty(): Promise<void> {
  await db()`delete from investment_operation where user_id = ${PERSON}`
  await db()`delete from ledger.cash_entry where user_id = ${PERSON}`
  await db()`delete from ledger.account where user_id = ${PERSON}`
  await db()`delete from auth_user where id = ${PERSON}`
}

before(empty)
after(async () => {
  await empty()
  await closeDb()
})

/** Starts the server as the image does, until it listens or stops. */
async function start(
  env: Record<string, string> = {},
): Promise<{ listens: boolean; exitCode: number | null }> {
  const server = spawn(process.execPath, [fileURLToPath(new URL('main.ts', import.meta.url))], {
    env: { ...process.env, PORT: '0', ...env },
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  const stopped = once(server, 'exit')
  let listens = false
  for await (const line of server.stdout) {
    listens = String(line).includes('listening')
    if (listens) server.kill()
  }
  await stopped
  return { listens, exitCode: server.exitCode }
}

test('the server answers once the operations recorded without an entry have theirs', async () => {
  await db()`
    insert into auth_user (id, name, email, "emailVerified")
    values (${PERSON}, 'main', 'main-person@test.local', true)
  `
  await db()`
    with broker as (
      insert into ledger.account (user_id, name, behavior) values (${PERSON}, 'Broker', 'investment') returning id
    )
    insert into investment_operation (user_id, account_id, type, amount, operated_on)
    select ${PERSON}, id, 'fee', 2, '2026-03-02' from broker
  `
  assert.equal((await start()).listens, true)
  assert.deepEqual(
    [...(await db()`select amount from ledger.cash_entry where user_id = ${PERSON}`)],
    [{ amount: '-2.00' }],
  )
})

test('the server stops when it cannot catch them up, and never listens', async () => {
  // Nothing answers on this port.
  assert.deepEqual(await start({ DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/nothing' }), {
    listens: false,
    exitCode: 1,
  })
})
