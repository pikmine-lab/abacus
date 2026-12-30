import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { contextFor, createAccount, createActor, declareMovement } from '@abacus/application'
import { db } from '@abacus/core/db'
import { today } from '@abacus/core/domain/period'
import { recordOperations } from '@abacus/core/services/investments'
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

async function call(userId: string, args: Record<string, unknown>) {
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
  const reply = (await client.callTool({ name: 'get_balance_history', arguments: args })) as {
    isError?: boolean
    content: { text: string }[]
  }
  const text = reply.content[0]!.text
  return { isError: reply.isError ?? false, text, json: () => JSON.parse(text) }
}

async function accountWithOneExpense(userId: string) {
  const person = await contextFor(userId)
  const account = await createAccount(person, {
    name: 'Courant',
    behavior: 'payment',
    openingBalance: '100',
    openedOn: '2026-03-01',
  })
  const shop = await createActor(person, { name: 'Épicerie' })
  await declareMovement(person, {
    happenedOn: '2026-03-05',
    amount: '30.5',
    sourceAccountId: account.id,
    targetActor: { id: shop.id },
  })
}

test('the balance of an account, day by day, as decimals with their currency', async () => {
  const userId = await seedUser()
  await accountWithOneExpense(userId)
  const reply = await call(userId, { account: 'Courant', from: '2026-03-04', to: '2026-03-06' })
  assert.equal(reply.isError, false, reply.text)
  assert.deepEqual(reply.json(), {
    account: 'Courant',
    currency: 'EUR',
    days: [
      { day: '2026-03-04', balance: '100.00' },
      { day: '2026-03-05', balance: '69.50' },
      { day: '2026-03-06', balance: '69.50' },
    ],
  })
})

test('with no window, the one the web home shows: this month, from the first declared day', async () => {
  const userId = await seedUser()
  await accountWithOneExpense(userId)
  const { days } = (await call(userId, { account: 'Courant' })).json() as { days: { day: string }[] }
  const month = today().slice(0, 7)
  const [y, m] = month.split('-').map(Number) as [number, number]
  const last = `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`
  const first = `${month}-01` > '2026-03-01' ? `${month}-01` : '2026-03-01'
  assert.equal(days[0]!.day, first)
  assert.equal(days.at(-1)!.day, last)
})

const monthEnd = () => {
  const month = today().slice(0, 7)
  const [y, m] = month.split('-').map(Number) as [number, number]
  return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`
}

test('with no window and nothing declared, the single day the web home draws: the end of this month', async () => {
  const userId = await seedUser()
  const person = await contextFor(userId)
  await createAccount(person, { name: 'Courant', behavior: 'payment', openedOn: '2026-03-01' })
  const reply = await call(userId, { account: 'Courant' })
  assert.equal(reply.isError, false, reply.text)
  assert.deepEqual(reply.json().days, [{ day: monthEnd(), balance: '0.00' }])
})

test('with no window and a history that starts after this month, no day, as the web home draws none', async () => {
  const userId = await seedUser()
  const person = await contextFor(userId)
  const account = await createAccount(person, {
    name: 'Courant',
    behavior: 'payment',
    openedOn: '2026-03-01',
  })
  const shop = await createActor(person, { name: 'Épicerie' })
  const later = new Date(Date.parse(`${monthEnd()}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
  await declareMovement(person, {
    happenedOn: later,
    amount: '10',
    sourceAccountId: account.id,
    targetActor: { id: shop.id },
  })
  const reply = await call(userId, { account: 'Courant' })
  assert.equal(reply.isError, false, reply.text)
  assert.deepEqual(reply.json().days, [])
})

test('the balance of the account asked for only, other accounts left out', async () => {
  const userId = await seedUser()
  const person = await contextFor(userId)
  await accountWithOneExpense(userId)
  await createAccount(person, {
    name: 'Livret',
    behavior: 'savings',
    openingBalance: '500',
    openedOn: '2026-03-01',
  })
  const reply = await call(userId, { account: 'Livret', from: '2026-03-05', to: '2026-03-05' })
  assert.deepEqual(reply.json().days, [{ day: '2026-03-05', balance: '500.00' }])
})

test('a window of exactly 366 days is answered', async () => {
  const userId = await seedUser()
  await accountWithOneExpense(userId)
  const reply = await call(userId, { account: 'Courant', from: '2025-03-06', to: '2026-03-06' })
  assert.equal(reply.isError, false, reply.text)
  assert.equal(reply.json().days.length, 366)
})

test('from without to, or to without from, is refused', async () => {
  const userId = await seedUser()
  await accountWithOneExpense(userId)
  for (const window of [{ from: '2026-03-04' }, { to: '2026-03-06' }]) {
    const reply = await call(userId, { account: 'Courant', ...window })
    assert.equal(reply.isError, true, JSON.stringify(window))
    assert.match(reply.text, /both from and to/)
  }
})

test('a window longer than 366 days, reversed, or an unknown account is refused', async () => {
  const userId = await seedUser()
  await accountWithOneExpense(userId)
  assert.equal(
    (await call(userId, { account: 'Courant', from: '2025-01-01', to: '2026-03-06' })).isError,
    true,
  )
  assert.equal(
    (await call(userId, { account: 'Courant', from: '2026-03-06', to: '2026-03-04' })).isError,
    true,
  )
  assert.equal(
    (await call(userId, { account: 'Inconnu', from: '2026-03-04', to: '2026-03-06' })).isError,
    true,
  )
})

test('an account named past 200 characters is not looked up', async () => {
  const userId = await seedUser()
  const name = 'x'.repeat(201)
  // Straight in the table: no entry takes a name this long.
  await db()`
    insert into ledger.account (user_id, name, behavior, opened_on)
    values (${userId}, ${name}, 'payment', '2026-03-01')
  `
  assert.equal((await call(userId, { account: name, from: '2026-03-01', to: '2026-03-02' })).isError, true)
})

test('the curve of an investment account counts what its operations moved, and ends on its balance', async () => {
  const userId = await seedUser()
  const person = await contextFor(userId)
  const broker = await createAccount(person, {
    name: 'PEA',
    behavior: 'investment',
    openingBalance: '100',
    openedOn: '2026-03-01',
  })
  await recordOperations(userId, [
    { accountId: broker.id, type: 'fee', amount: 30.5, operatedOn: '2026-03-03' },
  ])
  const reply = await call(userId, { account: 'PEA', from: '2026-03-02', to: '2026-03-03' })
  assert.deepEqual(reply.json().days, [
    { day: '2026-03-02', balance: '100.00' },
    { day: '2026-03-03', balance: '69.50' },
  ])
})

test('a day that does not exist is refused with a text', async () => {
  const userId = await seedUser()
  await accountWithOneExpense(userId)
  const reply = await call(userId, { account: 'Courant', from: '2026-02-01', to: '2026-02-31' })
  assert.deepEqual([reply.isError, reply.text], [true, REFUSALS.bad_day])
})
