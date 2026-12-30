import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { contextFor, Refusal } from '@abacus/application'
import { db } from '@abacus/core/db'
import { createAccount } from '@abacus/core/services/accounts'
import { createActor } from '@abacus/core/services/actors'
import { createAdjustment, recordBalanceCheck } from '@abacus/core/services/balanceChecks'
import { createActivity } from '@abacus/core/services/catalog'
import { confirmNextOccurrence, createSubscription } from '@abacus/core/services/commitments'
import { declareInvoice, settleInvoice } from '@abacus/core/services/invoices'
import { declareMovement } from '@abacus/core/services/movements'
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
  const text = reply.content[0]!.text
  return { isError: reply.isError ?? false, text, json: () => JSON.parse(text) }
}

interface Row {
  id: string
  activity?: string
  commitment?: string
  invoice?: { reference?: string; issuedOn: string }
  origin?: string
}

async function movements(userId: string): Promise<Row[]> {
  const reply = await call(userId, 'list_movements', { sortBy: 'date', direction: 'asc' })
  assert.equal(reply.isError, false, reply.text)
  return (reply.json() as { movements: Row[] }).movements
}

/** What the reading panel of the web adds to a row: the links of a movement. */
const links = ({ activity, commitment, invoice, origin }: Row) => ({ activity, commitment, invoice, origin })

test('list_movements names the activity of a movement, and nothing it does not carry', async () => {
  const userId = await seedUser()
  const account = await createAccount({
    userId,
    name: 'Courant',
    behavior: 'payment',
    openingBalance: 500,
    openedOn: '2026-01-01',
  })
  const workshop = await createActivity(userId, { name: 'Atelier' })
  const shop = await createActor(userId, { name: 'Quincaillerie' })
  const spent = (happenedOn: string, activityId?: string) =>
    declareMovement(userId, {
      happenedOn,
      amount: 10,
      sourceAccountId: account.id,
      targetActorId: shop.id,
      activityId,
    })
  await spent('2026-03-01', workshop.id)
  await spent('2026-03-02')
  const [filed, plain] = await movements(userId)
  assert.deepEqual(links(filed!), {
    activity: 'Atelier',
    commitment: undefined,
    invoice: undefined,
    origin: undefined,
  })
  // Absent, not null: a link the movement does not carry is left out.
  assert.deepEqual(
    ['activity', 'commitment', 'invoice', 'origin'].filter((key) => key in plain!),
    [],
  )
})

test('list_movements ties an occurrence and the refund of its share to their commitment', async () => {
  const userId = await seedUser()
  const account = await createAccount({
    userId,
    name: 'Courant',
    behavior: 'payment',
    openingBalance: 500,
    openedOn: '2026-01-01',
  })
  const stream = await createActor(userId, { name: 'Streamflix' })
  const paul = await createActor(userId, { name: 'Paul' })
  const subscription = await createSubscription(userId, {
    label: 'Streaming',
    actorId: stream.id,
    accountId: account.id,
    amount: 15,
    periodUnit: 'month',
    firstDueOn: '2026-03-05',
    refundShares: [{ debtorActorId: paul.id, amount: 5 }],
  })
  const { movement: occurrence } = await confirmNextOccurrence(userId, subscription.id)
  await declareMovement(userId, {
    happenedOn: '2026-03-08',
    amount: 5,
    sourceActorId: paul.id,
    targetAccountId: account.id,
    refundsMovementId: occurrence.id,
  })
  await declareMovement(userId, {
    happenedOn: '2026-03-09',
    amount: 30,
    sourceActorId: paul.id,
    targetAccountId: account.id,
    reservesCommitmentId: subscription.id,
  })
  const rows = await movements(userId)
  assert.deepEqual(rows.map(links), [
    { activity: undefined, commitment: 'Streaming', invoice: undefined, origin: 'commitment' },
    { activity: undefined, commitment: 'Streaming', invoice: undefined, origin: undefined },
    { activity: undefined, commitment: 'Streaming', invoice: undefined, origin: undefined },
  ])
})

test('list_movements names the invoice an income settles, and the balance check an adjustment settles', async () => {
  const userId = await seedUser()
  const account = await createAccount({
    userId,
    name: 'Pro',
    behavior: 'payment',
    openingBalance: 100,
    openedOn: '2026-01-01',
  })
  const freelance = await createActivity(userId, {
    name: 'Freelance',
    kind: 'business',
    startedOn: '2026-01-01',
    accountIds: [account.id],
  })
  const client = await createActor(userId, { name: 'ACME', activityId: freelance.id })
  const invoice = await declareInvoice(userId, {
    activityId: freelance.id,
    actorId: client.id,
    reference: 'F-2026-001',
    issuedOn: '2026-03-01',
    baseAmount: 1000,
    vatRate: 0,
  })
  await settleInvoice(userId, invoice.id, { accountId: account.id, date: '2026-03-15' })
  const unknown = await createActor(userId, { name: 'Inconnu' })
  const check = await recordBalanceCheck(userId, account.id, 1090, '2026-03-31')
  await createAdjustment(userId, check.check.id, { actorId: unknown.id })
  const rows = await movements(userId)
  assert.deepEqual(rows.map(links), [
    {
      activity: 'Freelance',
      commitment: undefined,
      invoice: { reference: 'F-2026-001', issuedOn: '2026-03-01' },
      origin: undefined,
    },
    { activity: 'Freelance', commitment: undefined, invoice: undefined, origin: 'balanceCheck' },
  ])
})

/** A user with `n` advanced expenses each paid back, and `n` invoices each settled. */
async function linkedRows(n: number): Promise<string> {
  const userId = await seedUser(`user-${n}`)
  const account = await createAccount({
    userId,
    name: 'Pro',
    behavior: 'payment',
    openingBalance: 100,
    openedOn: '2026-01-01',
  })
  const freelance = await createActivity(userId, {
    name: 'Freelance',
    kind: 'business',
    startedOn: '2026-01-01',
    accountIds: [account.id],
  })
  const client = await createActor(userId, { name: 'ACME', activityId: freelance.id })
  const paul = await createActor(userId, { name: 'Paul' })
  const shop = await createActor(userId, { name: 'Quincaillerie' })
  for (let i = 1; i <= n; i++) {
    const on = `2026-03-${String(i).padStart(2, '0')}`
    const expense = await declareMovement(userId, {
      happenedOn: on,
      amount: 20,
      sourceAccountId: account.id,
      targetActorId: shop.id,
      refundShares: [{ debtorActorId: paul.id, amount: 10 }],
    })
    await declareMovement(userId, {
      happenedOn: on,
      amount: 10,
      sourceActorId: paul.id,
      targetAccountId: account.id,
      refundsMovementId: expense.id,
    })
    const invoice = await declareInvoice(userId, {
      activityId: freelance.id,
      actorId: client.id,
      issuedOn: on,
      baseAmount: 100,
      vatRate: 0,
    })
    await settleInvoice(userId, invoice.id, { accountId: account.id, date: on })
  }
  return userId
}

/**
 * How many queries reach the database while `run` runs, without the one the
 * driver sends of itself on each connection it opens, to know the array types:
 * a connection opens when several queries overlap, whatever a tool reads.
 */
async function queriesDuring(run: () => Promise<unknown>): Promise<number> {
  const options = db().options as { debug?: unknown }
  let count = 0
  options.debug = (_connection: number, query: string) => {
    if (!query.includes('pg_catalog.pg_type')) count++
  }
  try {
    await run()
  } finally {
    delete options.debug
  }
  return count
}

test('list_movements reads the same number of queries for ten times the linked rows', async () => {
  const few = await linkedRows(2)
  const many = await linkedRows(20)
  const listed = (userId: string) => queriesDuring(() => movements(userId))
  assert.equal(await listed(many), await listed(few))
})

test('declare_movements records the lines around one whose currency nobody quotes', async () => {
  const userId = await seedUser()
  await createAccount({ userId, name: 'Courant', behavior: 'payment', openedOn: '2026-01-01' })
  await createActor(userId, { name: 'Quincaillerie' })
  const today = new Date().toISOString().slice(0, 10)
  const spent = (note: string, currency?: string) => ({
    type: 'expense',
    date: today,
    amount: 10,
    account: 'Courant',
    actor: 'Quincaillerie',
    note,
    ...(currency ? { currency } : {}),
  })

  const reply = await call(userId, 'declare_movements', {
    movements: [spent('before'), spent('unknown', 'XXX'), spent('after', 'USD')],
  })

  assert.equal(reply.isError, false, reply.text)
  const { results, declared, failed } = reply.json() as {
    results: { ok: boolean; error?: string; eurAmount?: number }[]
    declared: number
    failed: number
  }
  assert.deepEqual([declared, failed], [2, 1])
  assert.deepEqual(
    results.map((r) => r.ok),
    [true, false, true],
  )
  assert.equal(
    results[1]?.error,
    'No rate is known for that currency on that date. Check the ISO code (USD, GBP…); if it is right, ask the user for the euros the bank moved and pass them as eurAmount.',
  )
  assert.equal(results[2]?.eurAmount, 8.6)
  assert.equal((await movements(userId)).length, 2)
})

test('declare_movements records the lines around one the application layer refuses', async (t) => {
  const userId = await seedUser()
  await createAccount({ userId, name: 'Courant', behavior: 'payment', openedOn: '2026-01-01' })
  await createActor(userId, { name: 'Quincaillerie' })
  const spent = (note: string) => ({
    type: 'expense',
    date: '2026-03-01',
    amount: 10,
    account: 'Courant',
    actor: 'Quincaillerie',
    note,
  })
  // One transaction a line: the second is refused the way a migrated gesture refuses.
  const { mock } = t.mock.method(db(), 'begin')
  mock.mockImplementationOnce(() => Promise.reject(new Refusal('bad_currency', 'for developers')), 1)

  const reply = await call(userId, 'declare_movements', {
    movements: [spent('before'), spent('refused'), spent('after')],
  })

  assert.equal(reply.isError, false, reply.text)
  const { results, declared, failed } = reply.json() as {
    results: { index: number; ok: boolean; error?: string }[]
    declared: number
    failed: number
  }
  assert.deepEqual([declared, failed], [2, 1])
  assert.deepEqual(results[1], { index: 1, ok: false, error: REFUSALS.bad_currency })
  assert.equal((await movements(userId)).length, 2)
})
