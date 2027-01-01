import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { after, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { closeDb, db } from '@abacus/core/db'
import { assertTestDatabase } from '@abacus/test-harness/database'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const PERSON = 'main-person'
const OTHER = 'main-other'

async function empty(): Promise<void> {
  await db()`update ledger.movement set refunds_share_id = null where user_id = ${PERSON}`
  await db()`delete from recoveries.advance_share where user_id = ${PERSON}`
  await db()`delete from ledger.movement where user_id = ${PERSON}`
  await db()`delete from investments.plan where asset_id in (select id from asset where user_id = ${PERSON})`
  await db()`delete from commitments.commitment where user_id in (${PERSON}, ${OTHER})`
  await db()`delete from asset where user_id = ${PERSON}`
  await db()`delete from ledger.account where user_id in (${PERSON}, ${OTHER})`
  await db()`delete from ledger.actor where user_id in (${PERSON}, ${OTHER})`
  await db()`delete from auth_user where id in (${PERSON}, ${OTHER})`
}

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified")
    values (${PERSON}, 'main', 'main-person@test.local', true), (${OTHER}, 'other', 'main-other@test.local', true)
  `
})
after(async () => {
  await empty()
  await closeDb()
})

/** Starts the server as the image does, until it listens or stops. */
async function start(
  env: Record<string, string> = {},
): Promise<{ listens: boolean; exitCode: number | null; said: string }> {
  const server = spawn(process.execPath, [fileURLToPath(new URL('main.ts', import.meta.url))], {
    env: { ...process.env, PORT: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const stopped = once(server, 'close')
  let said = ''
  server.stderr.on('data', (text) => {
    said += text
  })
  let listens = false
  for await (const line of server.stdout) {
    listens = String(line).includes('listening')
    if (listens) server.kill()
  }
  await stopped
  return { listens, exitCode: server.exitCode, said }
}

test('the server answers once the asset a placement buys is known beyond its column', async () => {
  await db()`
    with everyday as (
      insert into ledger.account (user_id, name, behavior) values (${PERSON}, 'Everyday', 'payment') returning id
    ), broker as (
      insert into ledger.account (user_id, name, behavior) values (${PERSON}, 'Broker', 'investment') returning id, behavior
    ), asset as (
      insert into asset (user_id, name, nature) values (${PERSON}, 'House share', 'real_estate') returning id
    )
    insert into commitments.commitment (user_id, kind, label, account_id, target_account_id, target_account_behavior,
                                        asset_id, amount, period_unit, next_due_on)
    select ${PERSON}, 'investment_plan', 'House', everyday.id, broker.id, broker.behavior, asset.id, 50, 'month', '2026-04-01'
    from everyday, broker, asset
  `
  const plans = async () =>
    (
      await db()`
        select from investments.plan p
        join commitments.commitment c on c.id = p.commitment_id and c.asset_id = p.asset_id
        where c.user_id = ${PERSON}
      `
    ).length
  assert.equal(await plans(), 0)
  assert.equal((await start()).listens, true)
  assert.equal(await plans(), 1)
})

/** A movement tied to a commitment of `owner` on its own row alone, as an image that ignores the payments writes it. */
async function paidAlone(owner: string): Promise<void> {
  await db()`
    with account as (
      insert into ledger.account (user_id, name, behavior)
      values (${PERSON}, 'Everyday', 'payment'), (${OTHER}, 'Everyday', 'payment') returning id, user_id
    ), actor as (
      insert into ledger.actor (user_id, name) values (${PERSON}, 'Shop'), (${OTHER}, 'Shop') returning id, user_id
    ), commitment as (
      insert into commitments.commitment (user_id, kind, label, actor_id, account_id, amount, period_unit, next_due_on)
      select user_id, 'subscription', 'Rent', actor.id, account.id, 900, 'month', '2026-04-01'
      from account join actor using (user_id) where user_id = ${owner}
      returning id
    )
    insert into ledger.movement (user_id, happened_on, amount, source_account_id, target_actor_id, commitment_id)
    select user_id, '2026-03-01', 900, account.id, actor.id, commitment.id
    from account join actor using (user_id) cross join commitment where user_id = ${PERSON}
  `
}

const payments = async () => {
  const [row] = await db()<[{ count: number }]>`
    select count(*)::int as count from commitments.payment p
    join ledger.movement m on m.id = p.movement_id and m.commitment_id = p.commitment_id
    where m.user_id = ${PERSON}
  `
  return row.count
}

test('the server answers once the commitments paid without their payment have it', async () => {
  await paidAlone(PERSON)
  assert.equal(await payments(), 0)
  assert.equal((await start()).listens, true)
  assert.equal(await payments(), 1)
})

test('the server stops when a payment cannot be caught up, says why, and never listens', async () => {
  await paidAlone(OTHER)
  const { said, ...stopped } = await start()
  assert.deepEqual(stopped, { listens: false, exitCode: 1 })
  assert.match(said, /commitment_not_found/)
  assert.equal(await payments(), 0)
})

test('the server answers once what an income pays back is known beyond its column', async () => {
  await db()`
    with account as (
      insert into ledger.account (user_id, name, behavior) values (${PERSON}, 'Everyday', 'payment') returning id
    ), actor as (
      insert into ledger.actor (user_id, name) values (${PERSON}, 'Lea') returning id
    ), expense as (
      insert into ledger.movement (user_id, happened_on, amount, source_account_id, target_actor_id)
      select ${PERSON}, '2026-03-01', 60, account.id, actor.id from account, actor returning id
    ), share as (
      insert into recoveries.advance_share (user_id, movement_id, debtor_actor_id, amount)
      select ${PERSON}, expense.id, actor.id, 30 from expense, actor returning id
    )
    insert into ledger.movement (user_id, happened_on, amount, source_actor_id, target_account_id, refunds_share_id)
    select ${PERSON}, '2026-03-02', 30, actor.id, account.id, share.id from account, actor, share
  `
  const refunds = async () =>
    (
      await db()`
        select from recoveries.refund r
        join ledger.movement m on m.id = r.movement_id and m.refunds_share_id = r.share_id
        where m.user_id = ${PERSON}
      `
    ).length
  assert.equal(await refunds(), 0)
  assert.equal((await start()).listens, true)
  assert.equal(await refunds(), 1)
})

test('the server stops when the database does not answer, and never listens', async () => {
  // Nothing answers on this port.
  const { said, ...stopped } = await start({ DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/nothing' })
  assert.deepEqual(stopped, { listens: false, exitCode: 1 })
  assert.match(said, /ECONNREFUSED/)
})
