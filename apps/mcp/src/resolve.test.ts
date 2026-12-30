import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import {
  accounts,
  type Context,
  cards,
  categories,
  commitments,
  contextFor,
  createAccount,
  createActor,
  createCard,
  createCategory,
  createSubscription,
} from '@abacus/application'
import { db } from '@abacus/core/db'
import { createActivity } from '@abacus/core/services/catalog'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { AuthInfo } from '@modelcontextprotocol/server'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { seedUser, setupDb, teardownDb, truncateAll } from '../../../packages/core/test/helpers.ts'
import { userIdOf } from './auth.ts'
import { buildServer } from './server.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

async function call(userId: string, tool: string, args: Record<string, unknown>): Promise<string> {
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
  const text = reply.content[0]?.text ?? ''
  assert.ok(!reply.isError, text)
  return text
}

/** The text of every query sent to the database while this runs. */
async function sentBy(work: () => Promise<unknown>): Promise<string[]> {
  const { options } = db()
  const { debug } = options
  const sent: string[] = []
  options.debug = (_connection, query) => void sent.push(query)
  try {
    await work()
  } finally {
    options.debug = debug
  }
  return sent
}

/** Someone with two accounts of money, one of investment, a card, two categories and an activity. */
async function someone(): Promise<Context> {
  const person = await contextFor(await seedUser())
  const { id: accountId } = await createAccount(person, { name: 'Courant', behavior: 'payment' })
  await createAccount(person, { name: 'Livret', behavior: 'savings' })
  await createAccount(person, { name: 'PEA', behavior: 'investment' })
  await createCard(person, { name: 'Visa', accountId, expiryMonth: '2099-01', debitMode: 'immediate' })
  await createCategory(person, { name: 'Courses' })
  await createCategory(person, { name: 'Loisirs' })
  await createActor(person, { name: 'Quincaillerie' })
  await createActivity(person.userId, { name: 'Atelier', kind: 'business', startedOn: '2026-01-01' })
  return person
}

const spent = {
  type: 'expense',
  date: '2026-03-01',
  amount: 30,
  account: 'Courant',
  actor: 'Quincaillerie',
  category: 'Courses',
  card: 'Visa',
}
const moved = { type: 'transfer', date: '2026-03-02', amount: 5, account: 'Courant', toAccount: 'Livret' }
const fee = { account: 'PEA', type: 'fee', date: '2026-03-03', amount: 2 }

test('a call reads the accounts, the cards and the categories once, however many names it carries', async () => {
  const person = await someone()
  const { userId } = person
  // A name is looked up in what these answer, balances and statements included.
  const lists = new Set([
    ...(await sentBy(() => accounts(person, {}))),
    ...(await sentBy(() => cards(person, {}))),
    ...(await sentBy(() => categories(person, {}))),
  ])
  assert.ok(lists.size >= 4, 'the lists are read in queries of their own')
  const reads = async (tool: string, args: Record<string, unknown>) =>
    (await sentBy(() => call(userId, tool, args))).filter((query) => lists.has(query)).length

  for (const [tool, one, many] of [
    ['declare_movements', { movements: [spent] }, { movements: [spent, moved, spent, moved] }],
    ['record_investment_operations', { operations: [fee] }, { operations: [fee, fee, fee] }],
    [
      'manage_activities',
      { action: 'set_accounts', name: 'Atelier', accounts: ['Courant'] },
      { action: 'set_accounts', name: 'Atelier', accounts: ['Courant', 'Livret'] },
    ],
    [
      'manage_activities',
      { action: 'set_exceptions', name: 'Atelier', categories: ['Courses'] },
      { action: 'set_exceptions', name: 'Atelier', categories: ['Courses', 'Loisirs'] },
    ],
  ] as const) {
    const few = await reads(tool, one)
    assert.ok(few > 0, `${tool} looks its names up in these lists`)
    assert.equal(await reads(tool, many), few, tool)
  }

  const { results } = JSON.parse(await call(userId, 'declare_movements', { movements: [spent] })) as {
    results: { movementId: string }[]
  }
  const correct = { action: 'correct', movement: results[0]?.movementId, account: 'Courant' }
  const expense = await reads('fix_movement', { ...correct, type: 'expense', actor: 'Quincaillerie' })
  const transfer = { ...correct, type: 'transfer', toAccount: 'Livret', category: 'none', card: 'none' }
  assert.equal(await reads('fix_movement', transfer), expense, 'fix_movement')
})

test('a batch still refuses each unknown name on its line, and finds the actor an earlier line created', async () => {
  const { userId } = await someone()
  const declare = async (movements: object[]) =>
    JSON.parse(await call(userId, 'declare_movements', { movements, createUnknownActors: true })) as {
      results: { ok: boolean; error?: string; createdActor?: string }[]
    }
  const { results } = await declare([
    { ...spent, actor: 'Boulangerie' },
    { ...spent, account: 'Joint' },
    { ...spent, card: 'Gold' },
    { ...spent, category: 'Voyages' },
    { ...spent, actor: 'boulangerie', account: ' courant ' },
  ])
  assert.deepEqual(
    results.map(
      ({ ok, error, createdActor }) => error?.split('. ').slice(0, 2).join('. ') ?? { ok, createdActor },
    ),
    [
      { ok: true, createdActor: 'Boulangerie' },
      'No account named "Joint". Existing accounts: Courant, Livret, PEA',
      'No card named "Gold". Existing cards: Visa',
      'No category "Voyages". Existing categories: Courses, Loisirs',
      { ok: true, createdActor: undefined },
    ],
  )
})

test('an account a call creates is found by the next one', async () => {
  const { userId } = await someone()
  await call(userId, 'declare_movements', { movements: [moved] })
  await call(userId, 'manage_accounts', { action: 'create', name: 'Joint', behavior: 'payment' })
  const { failed } = JSON.parse(
    await call(userId, 'declare_movements', { movements: [{ ...moved, toAccount: 'Joint' }] }),
  ) as { failed: number }
  assert.equal(failed, 0)
})

test('a batch of occurrences reads the commitments once, however many lines it carries', async () => {
  const person = await contextFor(await seedUser())
  const { id: accountId } = await createAccount(person, {
    name: 'Courant',
    behavior: 'payment',
    openedOn: '2026-01-01',
  })
  const labels = ['Streaming', 'Musique', 'Presse']
  for (const label of labels)
    await createSubscription(person, {
      label,
      actor: { name: label, create: true },
      accountId,
      amount: '12',
      periodUnit: 'month',
      firstDueOn: '2026-03-05',
    })
  const [list] = await sentBy(() => commitments(person, { activeOnly: false }))
  assert.ok(list)
  const reads = async (names: string[]) => {
    const items = names.map((commitment) => ({ commitment, action: 'confirm' }))
    const sent = await sentBy(() => call(person.userId, 'confirm_due_movements', { items }))
    return sent.filter((query) => query === list).length
  }
  assert.equal(await reads(['Streaming']), 1)
  assert.equal(await reads(labels), 1)
})
