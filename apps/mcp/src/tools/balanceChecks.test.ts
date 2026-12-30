import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { closeAccount, contextFor, createAccount, createActor, listActors } from '@abacus/application'
import { db } from '@abacus/core/db'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { AuthInfo } from '@modelcontextprotocol/server'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { seedUser, setupDb, teardownDb, truncateAll } from '../../../../packages/core/test/helpers.ts'
import { userIdOf } from '../auth.ts'
import { REFUSALS } from '../refusals.ts'
import { buildServer } from '../server.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

async function call(userId: string, tool: string, args: Record<string, unknown>) {
  const authInfo: AuthInfo = { token: 'test', clientId: userId, scopes: ['mcp'], extra: { userId } }
  const handler = createMcpHandler(async ({ authInfo: info }) =>
    buildServer(await contextFor(userIdOf(info))),
  )
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://in-process.test/mcp'), {
      fetch: (url, init) => handler.fetch(new Request(url, init), { authInfo }),
    }),
  )
  const reply = (await client.callTool({ name: tool, arguments: args })) as {
    isError?: boolean
    content: { text: string }[]
  }
  const [first, ...more] = reply.content.map(({ text }) => text)
  const text = first!
  return { isError: reply.isError ?? false, text, more, json: () => JSON.parse(text) }
}

// 500 characters, each one an emoji written with two UTF-16 units, as the web accepts it.
const longestNote = '🙂'.repeat(500)

test('a check note is counted in characters: 500 emojis are kept, 501 refused', async () => {
  const userId = await seedUser()
  const person = await contextFor(userId)
  await createAccount(person, { name: 'Courant', behavior: 'payment', openedOn: '2026-03-01' })
  const record = (note: string) =>
    call(userId, 'record_balance_check', { account: 'Courant', balance: 0, date: '2026-03-02', note })
  const kept = await record(longestNote)
  assert.equal(kept.isError, false, kept.text)
  assert.equal((await record(`${longestNote}🙂`)).isError, true)

  const [check] = (await call(userId, 'manage_balance_checks', { action: 'list' })).json() as {
    checkId: string
  }[]
  const correct = (note: string) =>
    call(userId, 'manage_balance_checks', { action: 'correct', check: check!.checkId, note })
  const corrected = await correct(longestNote)
  assert.equal(corrected.isError, false, corrected.text)
  assert.equal((await correct(`${longestNote}🙂`)).isError, true)
})

/** What a tool answers when it works; anything else fails the test in its own words. */
async function answer(userId: string, tool: string, args: Record<string, unknown>) {
  const { isError, text, json } = await call(userId, tool, args)
  assert.equal(isError, false, text)
  return json()
}

test('a check is recorded, settled, corrected and deleted, each answer saying where it stands', async () => {
  const userId = await seedUser()
  const person = await contextFor(userId)
  await createAccount(person, { name: 'Courant', behavior: 'payment' })
  await createActor(person, { name: 'Inconnu' })

  const recorded = await answer(userId, 'record_balance_check', {
    account: 'courant',
    balance: -40.5,
    date: '2026-03-02',
    note: 'lu au guichet',
  })
  const { checkId } = recorded
  assert.deepEqual(recorded, {
    checkId,
    declared: -40.5,
    computed: 0,
    gap: -40.5,
    guidance:
      '40.5 € of outflows are missing. Ask the user what was forgotten, declare it, then check again; otherwise settle in bulk with settle_check_gap (checkId below).',
  })

  const settled = await answer(userId, 'settle_check_gap', { checkId, actor: 'Inconnu', ghost: true })
  const { movementId } = settled
  assert.deepEqual(settled, { movementId, kind: 'expense', amount: 40.5, ghost: true })
  assert.deepEqual(await answer(userId, 'manage_balance_checks', { action: 'list', account: 'Courant' }), [
    {
      checkId,
      account: 'Courant',
      on: '2026-03-02',
      declared: -40.5,
      computed: 0,
      gap: -40.5,
      settledByMovement: movementId,
      note: 'lu au guichet',
    },
  ])

  const correct = (args: object) =>
    answer(userId, 'manage_balance_checks', { action: 'correct', check: checkId, ...args })
  const corrected = { checkId, on: '2026-03-03', declared: 12, computed: 0, gap: 12 }
  assert.deepEqual(await correct({ balance: 12, date: '2026-03-03', note: 'none' }), {
    ...corrected,
    adjustment: 'The adjustment settling this check was realigned on the new gap.',
  })
  assert.deepEqual(await correct({ balance: 0 }), {
    ...corrected,
    declared: 0,
    gap: 0,
    adjustment: 'Nothing was left to settle: the adjustment was removed.',
  })
  assert.deepEqual(await correct({}), {
    ...corrected,
    declared: 0,
    gap: 0,
    adjustment: 'No adjustment settles this check.',
  })

  assert.deepEqual(await answer(userId, 'manage_balance_checks', { action: 'delete', check: checkId }), {
    checkId,
    deleted: true,
    note: 'Its adjustment, if any, went with it.',
  })
  assert.deepEqual(await answer(userId, 'manage_balance_checks', { action: 'list' }), [])
})

test('a list cut short says where the older checks start, beside the checks it gives', async () => {
  const userId = await seedUser()
  const person = await contextFor(userId)
  const { id } = await createAccount(person, { name: 'Courant', behavior: 'payment' })
  await db()`
    insert into ledger.balance_check (user_id, account_id, checked_on, declared_balance, computed_balance)
    select ${userId}, ${id}, date '2026-01-01' + n, n, 0 from generate_series(1, 51) n
  `
  const list = (args: object = {}) => call(userId, 'manage_balance_checks', { action: 'list', ...args })
  const first = await list()
  assert.equal(first.json().length, 50)
  assert.equal(first.more.length, 1)
  const { next } = JSON.parse(first.more[0]!)

  const last = await list({ account: 'Courant', after: next })
  assert.deepEqual(
    last.json().map(({ on }: { on: string }) => on),
    ['2026-01-02'],
  )
  assert.deepEqual(last.more, [])
  assert.equal((await list({ after: 'yesterday' })).text, REFUSALS.invalid_input)
})

test('what cannot be recorded says why, and leaves nothing behind', async () => {
  const userId = await seedUser()
  const person = await contextFor(userId)
  const { id } = await createAccount(person, { name: 'Courant', behavior: 'payment' })
  const refused = async (tool: string, args: object, text: string) => {
    const reply = await call(userId, tool, { ...args })
    assert.deepEqual([reply.isError, reply.text], [true, text])
  }

  const check = { account: 'Courant', balance: 40 }
  await refused('record_balance_check', { ...check, date: '2026-02-31' }, REFUSALS.bad_day)
  await refused('record_balance_check', { ...check, balance: 1e10 }, REFUSALS.invalid_input)
  assert.deepEqual(await answer(userId, 'manage_balance_checks', { action: 'list' }), [])

  const { checkId } = await answer(userId, 'record_balance_check', { ...check, date: '2026-03-02' })
  await refused(
    'manage_balance_checks',
    { action: 'correct', check: checkId, date: '2026-02-31' },
    REFUSALS.bad_day,
  )
  await refused('manage_balance_checks', { action: 'delete', check: 'the last one' }, REFUSALS.invalid_input)

  // Whoever the gap is put down to has to exist: this tool creates nobody.
  const unknown = await call(userId, 'settle_check_gap', { checkId, actor: 'Inconnu' })
  assert.match(unknown.text, /^Unknown actor "Inconnu"/)
  assert.deepEqual((await listActors(person, {})).actors, [])
  await createActor(person, { name: 'Inconnu' })
  await closeAccount(person, { id, closedOn: '2026-03-01' })
  await refused('settle_check_gap', { checkId, actor: 'Inconnu' }, REFUSALS.account_closed)
})
