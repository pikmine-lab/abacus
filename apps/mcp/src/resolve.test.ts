import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import {
  accounts,
  assets,
  type Context,
  cancelCommitment,
  cards,
  categories,
  commitmentNames,
  commitments,
  confirmOccurrence,
  contextFor,
  createAccount,
  createActor,
  createCard,
  createCategory,
  createFinancing,
  createSubscription,
  declareAsset,
  editCommitment,
  financingSchedule,
  movements,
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

async function answered(userId: string, tool: string, args: Record<string, unknown>) {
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
  return { refused: reply.isError ?? false, text }
}

async function call(userId: string, tool: string, args: Record<string, unknown>): Promise<string> {
  const { refused, text } = await answered(userId, tool, args)
  assert.ok(!refused, text)
  return text
}

/** The text of every query sent to the database while this runs. */
async function sentBy(work: () => Promise<unknown>): Promise<string[]> {
  const { options } = db()
  const { debug } = options
  const sent: string[] = []
  options.debug = (_connection, query) => {
    // The driver reads the types of the base on each connection it opens: no entry asks for that.
    if (!query.includes('pg_catalog.pg_type')) sent.push(query)
  }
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

test('a batch of operations reads the assets once, however many lines name one', async () => {
  const person = await someone()
  for (const name of ['Monde', 'Or']) await declareAsset(person, { name })
  const list = new Set(await sentBy(() => assets(person, {})))
  assert.ok(list.size > 0)
  const buy = { account: 'PEA', type: 'buy', date: '2026-03-03', quantity: 1, amount: 2 }
  const reads = async (count: number) => {
    const operations = Array.from({ length: count }, (_, i) => ({ ...buy, asset: i % 2 ? 'Monde' : ' or ' }))
    const sent = await sentBy(() => call(person.userId, 'record_investment_operations', { operations }))
    return sent.filter((query) => list.has(query)).length
  }
  const few = await reads(20)
  assert.ok(few > 0, 'the names are looked up in this list')
  assert.equal(few, list.size)
  assert.equal(await reads(200), few)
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
  const [list] = await sentBy(() => commitmentNames(person, {}))
  assert.ok(list)
  const reads = async (names: string[]) => {
    const items = names.map((commitment) => ({ commitment, action: 'confirm' }))
    const sent = await sentBy(() => call(person.userId, 'confirm_due_movements', { items }))
    return sent.filter((query) => query === list).length
  }
  assert.equal(await reads(['Streaming']), 1)
  assert.equal(await reads(labels), 1)
})

/** A subscription in dollars, one ended, one paid off, and a financing whose name another one bears. */
async function committed() {
  const person = await contextFor(await seedUser())
  const { id: accountId } = await createAccount(person, {
    name: 'Courant',
    behavior: 'payment',
    openedOn: '2026-01-01',
  })
  const actor = { name: 'Magasin', create: true }
  const subscribe = (label: string, firstDueOn: string, currency = 'EUR') =>
    createSubscription(person, {
      ...{ label, actor, accountId, firstDueOn, currency },
      amount: '12',
      periodUnit: 'month',
    })
  const finance = (label: string, firstDueOn: string, installmentsTotal: number) =>
    createFinancing(person, { label, actor, accountId, firstDueOn, installmentsTotal, totalAmount: '90' })
  await subscribe('Serveur', '2026-05-01', 'USD')
  const { commitment: ended } = await subscribe('Presse', '2026-01-05')
  await cancelCommitment(person, { id: ended.id })
  const { commitment: paidOff } = await finance('Casque', '2026-01-10', 1)
  await confirmOccurrence(person, { id: paidOff.id })
  const { commitment: late } = await finance('Canapé', '2026-04-10', 3)
  const { commitment: early } = await finance('canapé', '2026-03-10', 3)
  return { person, twins: [early, late] }
}

test('a name no commitment bears is answered with those that run, a name two bear with their ids', async () => {
  const { person, twins } = await committed()
  const show = (commitment: string) =>
    answered(person.userId, 'manage_financing_schedule', { action: 'show', commitment })

  assert.deepEqual(await show('Vélo'), {
    refused: true,
    text: 'No commitment "Vélo". Active commitments: canapé, Canapé, Serveur.',
  })
  assert.deepEqual(await show(' CANAPÉ '), {
    refused: true,
    text: `Several commitments are labeled " CANAPÉ ". Use the id: ${twins.map(({ id, label }) => `${label} (${id})`).join(', ')}.`,
  })
  const [early] = twins
  assert.equal(JSON.parse((await show(early!.id)).text).nextDueOn, '2026-03-10')
  // One that ended is still found, by its name as by its id.
  assert.equal(JSON.parse((await show('casque')).text).label, 'Casque')
})

test('a commitment is found by its name without working out what covers it, nor asking for a rate', async () => {
  const { person } = await committed()
  const { commitments: named } = await commitmentNames(person, {})
  const idOf = (label: string) => named.find((c) => c.label === label)!.id
  // What the review of the commitments reads on top of their names: what covers each, among the rest.
  const names = await sentBy(() => commitmentNames(person, {}))
  const review = await sentBy(() => commitments(person, { activeOnly: false }))
  const workings = new Set(review.filter((query) => !names.includes(query)))
  assert.ok(workings.size > 0, 'the review reads more than the names')
  await db()`delete from instrument`
  const worksOut = async (work: () => Promise<unknown>) =>
    (await sentBy(work)).filter((query) => workings.has(query)).length

  const engagedUntil = '2027-01-01'
  // Finding a commitment by its name adds nothing to what the entry behind the tool works out itself.
  for (const [tool, args, entry] of [
    [
      'manage_financing_schedule',
      { action: 'show', commitment: 'Casque' },
      () => financingSchedule(person, { id: idOf('Casque') }),
    ],
    [
      'update_commitment',
      { commitment: 'Serveur', engagedUntil },
      () => editCommitment(person, { id: idOf('Serveur'), engagedUntil }),
    ],
    ['list_movements', {}, () => movements(person, {})],
  ] as const)
    assert.equal(await worksOut(() => call(person.userId, tool, args)), await worksOut(entry), tool)
  assert.equal((await db()`select from instrument`).length, 0)
})
