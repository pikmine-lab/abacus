import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { contextFor } from '@abacus/application'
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

async function call(userId: string, name: string, args: Record<string, unknown>) {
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
  const reply = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean
    content: { text: string }[]
  }
  const text = reply.content[0]!.text
  return { isError: reply.isError ?? false, text, json: () => JSON.parse(text) }
}

test('a day that does not exist is refused with a text, and the account stays as it was', async () => {
  const userId = await seedUser()
  const account = { name: 'Courant', behavior: 'payment' }
  const refused = await call(userId, 'manage_accounts', {
    action: 'create',
    ...account,
    openedOn: '2026-02-31',
  })
  assert.deepEqual([refused.isError, refused.text], [true, REFUSALS.invalid_input])

  await call(userId, 'manage_accounts', { action: 'create', ...account })
  const closed = await call(userId, 'manage_accounts', {
    action: 'close',
    name: 'Courant',
    closedOn: '2026-02-31',
  })
  assert.deepEqual([closed.isError, closed.text], [true, REFUSALS.invalid_input])
  const { accounts } = (await call(userId, 'manage_accounts', { action: 'list' })).json()
  assert.deepEqual(accounts, [
    { name: 'Courant', behavior: 'payment', balance: 0, lastCheckedOn: 'never checked' },
  ])
})

test('an empty institution or group says nothing, as "none" does', async () => {
  const userId = await seedUser()
  await call(userId, 'manage_accounts', {
    action: 'create',
    name: 'Courant',
    behavior: 'payment',
    institution: '',
  })
  await call(userId, 'manage_categories', { action: 'create', name: 'Courses', group: 'Maison' })
  const cleared = await call(userId, 'manage_categories', { action: 'update', name: 'Courses', group: '' })
  assert.deepEqual([cleared.isError, cleared.json().group], [false, undefined])
  const { accounts } = (await call(userId, 'manage_accounts', { action: 'list' })).json()
  assert.equal(accounts[0].institution, undefined)
})

test('a statement debited on a wrong day is refused with the day that corrects it', async () => {
  const userId = await seedUser()
  await call(userId, 'manage_accounts', { action: 'create', name: 'Courant', behavior: 'payment' })
  await call(userId, 'manage_cards', {
    action: 'create',
    name: 'Gold',
    account: 'Courant',
    expiry: '2099-09',
    debit: 'deferred',
    cutOffDay: 25,
    cutOffShift: 'none',
    debitDay: 31,
    debitShift: 'none',
  })
  await call(userId, 'declare_movements', {
    createUnknownActors: true,
    movements: [
      {
        type: 'expense',
        date: '2026-03-20',
        amount: 40,
        account: 'Courant',
        actor: 'Épicerie',
        card: 'Gold',
      },
    ],
  })
  const validate = (debitedOn: string) =>
    call(userId, 'manage_card_statements', { action: 'validate', card: 'Gold', debitedOn })
  const early = await validate('2026-03-24')
  assert.deepEqual(
    [early.isError, early.text],
    [true, 'The cycle of "Gold" closes on 2026-03-25: it cannot be debited before'],
  )
  const ahead = await validate('2099-01-01')
  assert.deepEqual(
    [ahead.isError, ahead.text],
    [true, '2099-01-01 has not come yet: a statement is validated once the bank has debited it'],
  )
  assert.equal((await validate('2026-02-31')).text, REFUSALS.invalid_input)
  assert.deepEqual((await validate('2026-03-31')).json(), {
    card: 'Gold',
    statement: {
      cutOff: '2026-03-25',
      expectedOn: '2026-03-31',
      debitedOn: '2026-03-31',
      amount: 40,
      purchases: 1,
    },
  })
})
