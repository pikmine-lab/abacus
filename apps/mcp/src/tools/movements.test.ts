import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import {
  confirmOccurrence,
  contextFor,
  createAccount,
  createActor,
  createCard,
  createCategory,
  createFinancing,
  createSubscription,
  declareMovement,
  listActors,
  Refusal,
  recordBalanceCheck,
  settleCheckGap,
} from '@abacus/application'
import { db } from '@abacus/core/db'
import { createActivity } from '@abacus/core/services/catalog'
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
  const { commitment: subscription } = await createSubscription(person, {
    label: 'Streaming',
    actor: { id: stream.id },
    accountId: account.id,
    amount: '15',
    periodUnit: 'month',
    firstDueOn: '2026-03-05',
    refundShares: [{ debtor: { id: paul.id }, amount: '5' }],
  })
  const { movement: occurrence } = await confirmOccurrence(person, { id: subscription.id })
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

test('list_movements gives every field of each kind of movement, and no other', async () => {
  const userId = await seedUser()
  const person = await contextFor(userId)
  const opened = { openingBalance: '1000', openedOn: '2026-01-01' }
  const checking = await createAccount(person, { name: 'Courant', behavior: 'payment', ...opened })
  const savings = await createAccount(person, { name: 'Épargne', behavior: 'savings', ...opened })
  const pro = await createAccount(person, { name: 'Pro', behavior: 'payment', ...opened })
  const freelance = await createActivity(userId, {
    name: 'Freelance',
    kind: 'business',
    startedOn: '2026-01-01',
    vatRegistered: true,
    accountIds: [pro.id],
  })
  const card = { accountId: checking.id, expiryMonth: '2099-01' }
  const debit = await createCard(person, { ...card, name: 'Visa', debitMode: 'immediate' })
  const gold = await createCard(person, {
    ...card,
    name: 'Gold',
    debitMode: 'deferred',
    statementDay: 25,
    debitDay: 27,
    statementShift: 'none',
    debitShift: 'none',
  })
  const food = await createCategory(person, { name: 'Food' })
  const shop = await createActor(person, { name: 'Shop' })
  const acme = await createActor(person, { name: 'ACME', activityId: freelance.id })
  const gym = await createActor(person, { name: 'Gym' })
  const paul = await createActor(person, { name: 'Paul' })
  const spend = async (
    happenedOn: string,
    amount: string,
    more: Partial<Parameters<typeof declareMovement>[1]> = {},
  ) =>
    (
      await declareMovement(person, {
        happenedOn,
        amount,
        sourceAccountId: checking.id,
        targetActor: { id: shop.id },
        ...more,
      })
    ).movement
  const receive = async (
    happenedOn: string,
    amount: string,
    from: string,
    more: Partial<Parameters<typeof declareMovement>[1]> = {},
  ) =>
    (
      await declareMovement(person, {
        happenedOn,
        amount,
        sourceActor: { id: from },
        targetAccountId: checking.id,
        ...more,
      })
    ).movement

  const deferred = await spend('2026-01-26', '80', { cardId: gold.id })
  const groceries = await spend('2026-03-01', '40.50', {
    categoryId: food.id,
    cardId: debit.id,
    note: 'weekly',
    accrualMonth: '2026-02',
  })
  const invoice = await declareInvoice(userId, {
    activityId: freelance.id,
    actorId: acme.id,
    reference: 'F-2026-001',
    issuedOn: '2026-03-01',
    baseAmount: 1000,
    vatRate: 0,
  })
  await settleInvoice(userId, invoice.id, { accountId: pro.id, date: '2026-03-02' })
  const { movement: transfer } = await declareMovement(person, {
    happenedOn: '2026-03-03',
    amount: '100',
    sourceAccountId: checking.id,
    targetAccountId: savings.id,
  })
  const advance = await spend('2026-03-04', '90', {
    refundShares: [{ debtor: { id: paul.id }, amount: '30' }],
  })
  const refund = await receive('2026-03-05', '10', paul.id, { refundsMovementId: advance.id })
  const { commitment: subscription } = await createSubscription(person, {
    label: 'Gym membership',
    actor: { id: gym.id },
    accountId: checking.id,
    amount: '32',
    periodUnit: 'month',
    firstDueOn: '2026-03-10',
  })
  const feeding = await receive('2026-03-09', '50', paul.id, { reservesCommitmentId: subscription.id })
  const { movement: occurrence } = await confirmOccurrence(person, { id: subscription.id })
  const abroad = await spend('2026-03-12', '12', { currency: 'USD', eurAmount: '11' })
  const { movement: taxed } = await declareMovement(person, {
    happenedOn: '2026-03-13',
    amount: '120',
    vatAmount: '20',
    sourceAccountId: pro.id,
    targetActor: { id: shop.id },
    activityId: freelance.id,
  })
  const windfall = await receive('2026-03-14', '7', shop.id, { ghost: true })
  const { commitment: financing } = await createFinancing(person, {
    label: 'Sofa',
    actor: { id: shop.id },
    accountId: checking.id,
    totalAmount: '900',
    installmentsTotal: 3,
    firstDueOn: '2027-01-05',
    refundShares: [{ debtor: { id: paul.id }, amount: '300', perOccurrence: false }],
  })
  const claims = (await call(userId, 'list_outstanding_advances', {})).json() as {
    claimId: string
    advancedOn: { financing?: string }
  }[]
  const onSofa = claims.find((c) => c.advancedOn.financing)!
  const sofaRefund = await receive('2026-03-15', '100', paul.id, { refundsShareId: onSofa.claimId })

  const reply = await call(userId, 'list_movements', { sortBy: 'date', direction: 'asc' })

  assert.equal(reply.isError, false, reply.text)
  const listed = reply.json() as { movements: { id: string; claims?: { claimId: string }[] }[] }
  const claimId = listed.movements.find((m) => m.id === advance.id)?.claims?.[0]?.claimId
  const invoiced = listed.movements[2]!.id
  const expense = { kind: 'expense', account: 'Courant', counterparty: 'Shop' }
  const income = { kind: 'income', account: 'Courant', counterparty: 'Paul' }
  assert.deepEqual(listed, {
    order: 'date asc',
    movements: [
      {
        ...expense,
        id: deferred.id,
        date: '2026-02-27',
        purchasedOn: '2026-01-26',
        awaitingDebit: true,
        amount: 80,
        card: 'Gold',
      },
      {
        ...expense,
        id: groceries.id,
        date: '2026-03-01',
        month: '2026-02',
        amount: 40.5,
        category: 'Food',
        card: 'Visa',
        note: 'weekly',
      },
      {
        id: invoiced,
        date: '2026-03-02',
        kind: 'income',
        amount: 1000,
        account: 'Pro',
        counterparty: 'ACME',
        activity: 'Freelance',
        invoice: { reference: 'F-2026-001', issuedOn: '2026-03-01' },
      },
      {
        id: transfer.id,
        date: '2026-03-03',
        kind: 'transfer',
        amount: 100,
        account: 'Courant',
        counterparty: 'Épargne',
      },
      {
        ...expense,
        id: advance.id,
        date: '2026-03-04',
        amount: 90,
        claimState: 'open',
        claims: [
          { claimId, debtor: 'Paul', owed: 30, refunded: 10, state: 'open', lastRefundedOn: '2026-03-05' },
        ],
      },
      { ...income, id: refund.id, date: '2026-03-05', amount: 10, claimId, refunds: advance.id },
      {
        ...income,
        id: feeding.id,
        date: '2026-03-09',
        amount: 50,
        forCommitment: 'Gym membership',
        commitment: 'Gym membership',
      },
      {
        ...expense,
        id: occurrence.id,
        date: '2026-03-10',
        amount: 32,
        counterparty: 'Gym',
        drawnFromReserve: 32,
        commitment: 'Gym membership',
        origin: 'commitment',
      },
      { ...expense, id: abroad.id, date: '2026-03-12', amount: 11, paid: '12 USD' },
      {
        ...expense,
        id: taxed.id,
        date: '2026-03-13',
        amount: 120,
        account: 'Pro',
        vatAmount: 20,
        activity: 'Freelance',
      },
      { ...income, id: windfall.id, date: '2026-03-14', ghost: true, amount: 7, counterparty: 'Shop' },
      {
        ...income,
        id: sofaRefund.id,
        date: '2026-03-15',
        amount: 100,
        claimId: onSofa.claimId,
        refundsFinancing: financing.label,
        commitment: 'Sofa',
      },
    ],
  })
})

/** Someone with a current account, a card on it and one shop. */
async function shopper() {
  const userId = await seedUser()
  const person = await contextFor(userId)
  const account = await createAccount(person, {
    name: 'Courant',
    behavior: 'payment',
    openedOn: '2026-01-01',
  })
  const card = await createCard(person, {
    name: 'Visa',
    accountId: account.id,
    expiryMonth: '2099-01',
    debitMode: 'immediate',
  })
  const shop = await createActor(person, { name: 'Quincaillerie' })
  const spend = (note: string, happenedOn = '2026-03-01', cardId?: string) =>
    declareMovement(person, {
      happenedOn,
      amount: '10',
      sourceAccountId: account.id,
      targetActor: { id: shop.id },
      note,
      cardId,
    })
  const noted = async (args: Record<string, unknown> = {}) => {
    const reply = await call(userId, 'list_movements', args)
    assert.equal(reply.isError, false, reply.text)
    return (reply.json() as { movements: { note?: string }[] }).movements.map(({ note }) => note)
  }
  return { userId, account, card, shop, person, spend, noted }
}

test('list_movements assumes no period: what is dated later than today comes too', async () => {
  const { spend, noted } = await shopper()
  await spend('past')
  await spend('future', '2099-03-01')
  assert.deepEqual(await noted(), ['future', 'past'])
})

test('list_movements by card keeps what it paid and what was credited back to it', async () => {
  const { person, account, card, shop, spend, noted } = await shopper()
  await spend('paid by card', '2026-03-01', card.id)
  await spend('debited')
  await declareMovement(person, {
    happenedOn: '2026-03-02',
    amount: '4',
    sourceActor: { id: shop.id },
    targetAccountId: account.id,
    note: 'credited back',
    cardId: card.id,
  })
  assert.deepEqual(await noted({ card: 'Visa' }), ['credited back', 'paid by card'])
})

test('list_movements takes an empty category or activity for no filter', async () => {
  const { spend, noted } = await shopper()
  await spend('one')
  for (const args of [{ category: '' }, { activity: '' }, { account: '', actor: '', card: '', search: '' }])
    assert.deepEqual(await noted(args), ['one'], JSON.stringify(args))
})

test('list_movements lists a hundred lines unless told otherwise, five hundred at most', async () => {
  const { userId, spend, noted } = await shopper()
  for (let i = 0; i < 101; i++) await spend(`${i}`)
  assert.equal((await noted()).length, 100)
  assert.equal((await noted({ limit: 500 })).length, 101)
  for (const limit of [0, 501]) {
    const reply = await call(userId, 'list_movements', { limit })
    assert.equal(reply.isError, true, `limit ${limit}`)
  }
})

test('list_movements refuses a day that does not exist and a search over 200 characters', async () => {
  const { userId, spend, noted } = await shopper()
  await spend('one')
  assert.deepEqual(await noted({ search: 'x'.repeat(200) }), [])
  for (const args of [
    { from: '2026-02-31' },
    { to: '2026-13-01', reading: 'accrual' },
    { from: '0000-01-01' },
    { search: 'x'.repeat(201) },
    { search: 'a\0b' },
  ]) {
    const reply = await call(userId, 'list_movements', args)
    assert.equal(reply.isError, true, JSON.stringify(args))
  }
})

test('list_movements gives next only while a page remains, and after reads the following one', async () => {
  const { userId, spend } = await shopper()
  for (const day of [1, 2, 3]) await spend(`${day}`, `2026-03-0${day}`)
  const page = async (args: Record<string, unknown>) => {
    const reply = await call(userId, 'list_movements', args)
    assert.equal(reply.isError, false, reply.text)
    const { movements, next } = reply.json() as { movements: { note: string }[]; next?: string }
    return { notes: movements.map(({ note }) => note), next }
  }
  // A page that holds the whole selection, to the line, promises no other.
  const whole = await call(userId, 'list_movements', { limit: 3 })
  assert.equal('next' in whole.json(), false)
  const first = await page({ limit: 2 })
  assert.deepEqual(first.notes, ['3', '2'])
  assert.deepEqual(await page({ limit: 2, after: first.next }), { notes: ['1'], next: undefined })

  // Altered, or given for another sort.
  for (const args of [{ after: 'nowhere' }, { after: first.next, sortBy: 'amount' }]) {
    const reply = await call(userId, 'list_movements', args)
    assert.equal(reply.isError, true, JSON.stringify(args))
    assert.equal(reply.text, REFUSALS.bad_cursor)
  }
})

test('list_movements reads on after a name longer than one can be today', async () => {
  const { userId, spend } = await shopper()
  for (const day of [1, 2, 3]) await spend(`${day}`, `2026-03-0${day}`)
  // Written straight in the table, as names were before they had a length.
  await db()`update ledger.actor set name = ${'é'.repeat(400)} where user_id = ${userId}`
  const sorted = { sortBy: 'counterparty', limit: 2 }
  const first = await call(userId, 'list_movements', sorted)
  const { next } = first.json() as { next?: string }
  const rest = await call(userId, 'list_movements', { ...sorted, after: next })
  assert.equal(rest.isError, false, rest.text)
  assert.deepEqual(
    [first, rest].flatMap((reply) => reply.json().movements.map(({ note }: { note: string }) => note)),
    ['3', '2', '1'],
  )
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
