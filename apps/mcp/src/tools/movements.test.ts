import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import {
  contextFor,
  createAccount,
  createActor,
  declareMovement,
  listActors,
  Refusal,
  recordBalanceCheck,
  settleCheckGap,
} from '@abacus/application'
import { db } from '@abacus/core/db'
import { createActivity } from '@abacus/core/services/catalog'
import { confirmNextOccurrence, createSubscription } from '@abacus/core/services/commitments'
import { declareInvoice, settleInvoice } from '@abacus/core/services/invoices'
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
  const person = await contextFor(userId)
  const account = await createAccount(person, {
    name: 'Courant',
    behavior: 'payment',
    openingBalance: '500',
    openedOn: '2026-01-01',
  })
  const workshop = await createActivity(userId, { name: 'Atelier' })
  const shop = await createActor(person, { name: 'Quincaillerie' })
  const spent = (happenedOn: string, activityId?: string) =>
    declareMovement(person, {
      happenedOn,
      amount: '10',
      sourceAccountId: account.id,
      targetActor: { id: shop.id },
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
  const person = await contextFor(userId)
  const account = await createAccount(person, {
    name: 'Courant',
    behavior: 'payment',
    openingBalance: '500',
    openedOn: '2026-01-01',
  })
  const stream = await createActor(person, { name: 'Streamflix' })
  const paul = await createActor(person, { name: 'Paul' })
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
  await declareMovement(person, {
    happenedOn: '2026-03-08',
    amount: '5',
    sourceActor: { id: paul.id },
    targetAccountId: account.id,
    refundsMovementId: occurrence.id,
  })
  await declareMovement(person, {
    happenedOn: '2026-03-09',
    amount: '30',
    sourceActor: { id: paul.id },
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
  const person = await contextFor(userId)
  const account = await createAccount(person, {
    name: 'Pro',
    behavior: 'payment',
    openingBalance: '100',
    openedOn: '2026-01-01',
  })
  const freelance = await createActivity(userId, {
    name: 'Freelance',
    kind: 'business',
    startedOn: '2026-01-01',
    accountIds: [account.id],
  })
  const client = await createActor(person, { name: 'ACME', activityId: freelance.id })
  const invoice = await declareInvoice(userId, {
    activityId: freelance.id,
    actorId: client.id,
    reference: 'F-2026-001',
    issuedOn: '2026-03-01',
    baseAmount: 1000,
    vatRate: 0,
  })
  await settleInvoice(userId, invoice.id, { accountId: account.id, date: '2026-03-15' })
  const unknown = await createActor(person, { name: 'Inconnu' })
  const check = await recordBalanceCheck(person, {
    accountId: account.id,
    declaredBalance: '1090',
    checkedOn: '2026-03-31',
  })
  await settleCheckGap(person, { checkId: check.id, actor: { id: unknown.id } })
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
  const person = await contextFor(userId)
  const account = await createAccount(person, {
    name: 'Pro',
    behavior: 'payment',
    openingBalance: '100',
    openedOn: '2026-01-01',
  })
  const freelance = await createActivity(userId, {
    name: 'Freelance',
    kind: 'business',
    startedOn: '2026-01-01',
    accountIds: [account.id],
  })
  const client = await createActor(person, { name: 'ACME', activityId: freelance.id })
  const paul = await createActor(person, { name: 'Paul' })
  const shop = await createActor(person, { name: 'Quincaillerie' })
  for (let i = 1; i <= n; i++) {
    const on = `2026-03-${String(i).padStart(2, '0')}`
    const { movement: expense } = await declareMovement(person, {
      happenedOn: on,
      amount: '20',
      sourceAccountId: account.id,
      targetActor: { id: shop.id },
      refundShares: [{ debtor: { id: paul.id }, amount: '10' }],
    })
    await declareMovement(person, {
      happenedOn: on,
      amount: '10',
      sourceActor: { id: paul.id },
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
  const person = await contextFor(userId)
  await createAccount(person, { name: 'Courant', behavior: 'payment', openedOn: '2026-01-01' })
  await createActor(person, { name: 'Quincaillerie' })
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
  const person = await contextFor(userId)
  await createAccount(person, { name: 'Courant', behavior: 'payment', openedOn: '2026-01-01' })
  await createActor(person, { name: 'Quincaillerie' })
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

interface Line {
  index: number
  ok: boolean
  error?: string
  movementId?: string
  createdActor?: string
}

/** Declares these lines, and gives what the tool says of each. */
async function declaring(userId: string, lines: object[], createUnknownActors?: boolean): Promise<Line[]> {
  const reply = await call(userId, 'declare_movements', { movements: lines, createUnknownActors })
  assert.equal(reply.isError, false, reply.text)
  return (reply.json() as { results: Line[] }).results
}

/** Someone with a current account and one shop, and an expense of 30 euros at it to declare. */
async function atTheShop() {
  const userId = await seedUser()
  const person = await contextFor(userId)
  await createAccount(person, { name: 'Courant', behavior: 'payment', openedOn: '2026-01-01' })
  await createActor(person, { name: 'Quincaillerie' })
  const spent = {
    type: 'expense',
    date: '2026-03-01',
    amount: 30,
    account: 'Courant',
    actor: 'Quincaillerie',
  }
  const known = async () => (await listActors(person, {})).actors.map(({ name }) => name).sort()
  return { userId, spent, known }
}

test('declare_movements records the lines around one it cannot read, and says which and why', async () => {
  const { userId, spent } = await atTheShop()
  const results = await declaring(userId, [
    { ...spent, note: 'before' },
    { ...spent, date: '2026-02-31' },
    { ...spent, amount: 12_345_678_901 },
    { ...spent, note: 'after' },
  ])
  assert.deepEqual(
    results.filter(({ ok }) => !ok),
    [
      { index: 1, ok: false, error: REFUSALS.bad_day },
      { index: 2, ok: false, error: REFUSALS.bad_amount },
    ],
  )
  assert.equal((await movements(userId)).length, 2)
})

test('declare_movements gives the names close to an unknown one, and creates nobody', async () => {
  const { userId, spent, known } = await atTheShop()
  const [counterparty, debtor] = await declaring(userId, [
    { ...spent, actor: 'Quincailerie' },
    { ...spent, expectedRefunds: [{ from: 'Quincaillerie du port', amount: 10 }] },
  ])
  assert.match(
    counterparty?.error ?? '',
    /^Unknown actor "Quincailerie"\. Close existing names: Quincaillerie\./,
  )
  assert.match(
    debtor?.error ?? '',
    /^Unknown actor "Quincaillerie du port"\. Close existing names: Quincaillerie\./,
  )
  assert.deepEqual(await known(), ['Quincaillerie'])
  assert.deepEqual(await movements(userId), [])
})

test('declare_movements creates the actors said to be new, and tells the counterparty alone', async () => {
  const { userId, spent, known } = await atTheShop()
  const results = await declaring(
    userId,
    [
      { ...spent, actor: 'Boulangerie' },
      { ...spent, expectedRefunds: [{ from: 'Alex', amount: 10 }] },
      // Refused once both exist: neither stays.
      { ...spent, actor: 'Bistrot', expectedRefunds: [{ from: 'Camille', amount: 31 }] },
    ],
    true,
  )
  assert.deepEqual(
    results.map(({ ok, createdActor }) => ({ ok, createdActor })),
    [
      { ok: true, createdActor: 'Boulangerie' },
      { ok: true, createdActor: undefined },
      { ok: false, createdActor: undefined },
    ],
  )
  assert.deepEqual(await known(), ['Alex', 'Boulangerie', 'Quincaillerie'])
})

test('fix_movement detaches a movement from its month, said empty or none', async () => {
  const { userId, spent } = await atTheShop()
  const [line] = await declaring(userId, [{ ...spent, month: '2026-02' }])
  const fix = async (args: object) => {
    const reply = await call(userId, 'fix_movement', {
      movement: line?.movementId,
      action: 'correct',
      ...args,
    })
    assert.equal(reply.isError, false, reply.text)
    return (reply.json() as { month?: string }).month
  }
  assert.equal(await fix({ amount: 31 }), '2026-02')
  for (const month of ['', 'none']) {
    assert.equal(await fix({ month: '2026-01' }), '2026-01')
    assert.equal(await fix({ month }), undefined, `"${month}"`)
  }
})

test('fix_movement answers a movement it cannot reach by a refusal, never an error', async () => {
  const { userId } = await atTheShop()
  for (const action of ['correct', 'delete'])
    for (const [movement, code] of [
      ['the last one', 'invalid_input'],
      ['00000000-0000-4000-8000-000000000000', 'movement_not_found'],
    ] as const) {
      const reply = await call(userId, 'fix_movement', { movement, action })
      assert.equal(reply.isError, true)
      assert.equal(reply.text, REFUSALS[code], `${action} ${movement}`)
    }
})
