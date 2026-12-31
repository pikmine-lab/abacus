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
  accounts as listAccounts,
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
    _meta?: { code?: string }
  }
  const text = reply.content[0]!.text
  return { isError: reply.isError ?? false, text, code: reply._meta?.code, json: () => JSON.parse(text) }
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

interface Outstanding {
  claimId: string
  debtor: string
  owed: number
  refunded: number
  remaining: number
  account: string
  advancedOn: object
  plan?: { dueOn: string; amount: number }[]
  nextDueOn?: string
  nextDueAmount?: number
  late?: number
}

/** What a tool answers, once it was not refused. */
async function answer<T>(userId: string, tool: string, args: Record<string, unknown> = {}): Promise<T> {
  const reply = await call(userId, tool, args)
  assert.equal(reply.isError, false, reply.text)
  return reply.json() as T
}

const outstanding = (userId: string) => answer<Outstanding[]>(userId, 'list_outstanding_advances')

/** Someone who paid 90 for Alex and Sam, who owe 30 and 20 of it. */
async function paidForTwo() {
  const shop = await atTheShop()
  const { userId, spent } = shop
  const shares = [
    { from: 'Alex', amount: 30 },
    { from: 'Sam', amount: 20 },
  ]
  const bill = { ...spent, amount: 90, note: 'dinner', expectedRefunds: shares }
  const [line] = await declaring(userId, [bill], true)
  const [alex, sam] = await outstanding(userId)
  assert.ok(line?.movementId && alex && sam)
  /** An income of this amount from Alex, on that claim or on none. */
  const received = (amount: number, claimId?: string) => ({
    ...{ type: 'income', date: '2026-03-10', amount, account: 'Courant', actor: 'Alex' },
    ...(claimId && { claimId }),
  })
  return { ...shop, expense: line.movementId, alex, sam, received }
}

test('list_outstanding_advances says a plan, what comes next and what is late only when there is one', async () => {
  const { userId, expense, alex, sam, received } = await paidForTwo()
  const person = await contextFor(userId)
  const [account] = await listAccounts(person, {})
  await createFinancing(person, {
    label: 'Canapé',
    actor: { name: 'Meubles', create: true },
    accountId: account!.id,
    totalAmount: '300',
    installmentsTotal: 3,
    firstDueOn: '2026-04-01',
    refundShares: [{ debtor: { name: 'Paul', create: true }, amount: '100', perOccurrence: false }],
  })
  await declaring(userId, [received(12.5, alex.claimId)])
  await answer(userId, 'manage_claims', {
    claimId: alex.claimId,
    action: 'plan',
    lines: [
      { dueOn: '2026-03-20', amount: 15 },
      { dueOn: '2099-01-01', amount: 15 },
    ],
  })
  await answer(userId, 'manage_claims', {
    claimId: sam.claimId,
    action: 'plan',
    lines: [{ dueOn: '2099-01-01', amount: 20 }],
  })
  const onTheBill = {
    movementId: expense,
    date: '2026-03-01',
    paidTo: 'Quincaillerie',
    paid: 90,
    note: 'dinner',
  }
  const claims = await outstanding(userId)
  const sofa = claims[2]
  assert.deepEqual(claims, [
    {
      ...{ claimId: alex.claimId, debtor: 'Alex', owed: 30, refunded: 12.5, remaining: 17.5 },
      ...{ account: 'Courant', advancedOn: onTheBill },
      plan: [
        { dueOn: '2026-03-20', amount: 15 },
        { dueOn: '2099-01-01', amount: 15 },
      ],
      ...{ nextDueOn: '2026-03-20', nextDueAmount: 2.5, late: 2.5 },
    },
    {
      ...{ claimId: sam.claimId, debtor: 'Sam', owed: 20, refunded: 0, remaining: 20 },
      ...{ account: 'Courant', advancedOn: onTheBill },
      plan: [{ dueOn: '2099-01-01', amount: 20 }],
      // On time: not said to be late by zero.
      ...{ nextDueOn: '2099-01-01', nextDueAmount: 20 },
    },
    {
      ...{ claimId: sofa?.claimId, debtor: 'Paul', owed: 100, refunded: 0, remaining: 100 },
      account: 'Courant',
      advancedOn: { financing: 'Canapé', commitmentId: idOfFinancing(sofa), total: 300 },
    },
  ])
  const overview = await answer<{ outstandingAdvances: Outstanding[] }>(userId, 'get_overview')
  assert.deepEqual(overview.outstandingAdvances, claims)
})

const idOfFinancing = (claim: Outstanding | undefined) =>
  (claim?.advancedOn as { commitmentId?: string } | undefined)?.commitmentId

test('manage_claims plans equal payments or those given, and forgets them', async () => {
  const { userId, alex } = await paidForTwo()
  const manage = (args: object) => answer<object>(userId, 'manage_claims', { claimId: alex.claimId, ...args })
  assert.deepEqual(
    await manage({ action: 'plan', count: 4, firstDueOn: '2026-01-15', periodUnit: 'week', periodCount: 2 }),
    {
      claimId: alex.claimId,
      plan: ['2026-01-15', '2026-01-29', '2026-02-12', '2026-02-26'].map((dueOn) => ({ dueOn, amount: 7.5 })),
    },
  )
  // The lines are the plan, whatever else is said with them.
  const lines = [
    { dueOn: '2026-04-02', amount: 10.01 },
    { dueOn: '2026-04-01', amount: 19.99 },
  ]
  const both = { count: 3, firstDueOn: '2026-05-01', periodUnit: 'week', periodCount: 2 }
  assert.deepEqual(await manage({ action: 'plan', lines, ...both }), { claimId: alex.claimId, plan: lines })
  assert.deepEqual((await outstanding(userId))[0]?.plan, lines)
  assert.deepEqual(await manage({ action: 'drop_plan' }), { claimId: alex.claimId, plan: [] })
  assert.equal('plan' in (await outstanding(userId))[0]!, false)
})

test('manage_claims refuses an impossible plan in words, and keeps the one there is', async () => {
  const { userId, alex } = await paidForTwo()
  const plan = (args: object) =>
    call(userId, 'manage_claims', { claimId: alex.claimId, action: 'plan', ...args })
  assert.equal((await plan({ count: 2, firstDueOn: '2026-04-01' })).isError, false)
  const before = await outstanding(userId)
  const line = { dueOn: '2026-04-01', amount: 30 }
  for (const [args, code] of [
    [{ count: 2, firstDueOn: '2026-02-31' }, 'bad_day'],
    [{ lines: [{ ...line, dueOn: '2026-02-31' }] }, 'bad_day'],
    [
      {
        lines: [
          { ...line, amount: 29.996 },
          { ...line, amount: 0.004 },
        ],
      },
      'bad_amount',
    ],
    [{ count: 1601, firstDueOn: '2026-04-01' }, 'schedule_too_long'],
    [{ lines: Array(1601).fill(line) }, 'schedule_too_long'],
    [{ count: 2, firstDueOn: '2026-04-01', periodCount: 121 }, 'bad_period'],
    [{ count: 3, firstDueOn: '9999-12-01' }, 'bad_day'],
    [{ lines: [{ ...line, amount: 29 }] }, 'schedule_sum_mismatch'],
  ] as const) {
    const reply = await plan(args)
    const said = JSON.stringify(args).slice(0, 80)
    assert.deepEqual([reply.isError, reply.text, reply.code], [true, REFUSALS[code], code], said)
  }
  assert.deepEqual(await outstanding(userId), before)
})

test('manage_claims asks for what a plan misses before it looks for the claim', async () => {
  const { userId, alex } = await paidForTwo()
  for (const args of [{}, { count: 3 }, { firstDueOn: '2026-04-01' }]) {
    const reply = await call(userId, 'manage_claims', { claimId: alex.claimId, action: 'plan', ...args })
    assert.deepEqual(
      [reply.isError, reply.text],
      [true, 'plan requires either lines, or count and firstDueOn.'],
    )
  }
})

test('a claim removed gives the incomes its refunds became, one written off keeps them', async () => {
  const { userId, alex, sam, received } = await paidForTwo()
  const paid = await declaring(userId, [received(10, alex.claimId), received(5, alex.claimId)])
  const incomes = paid.map(({ movementId }) => movementId)
  assert.deepEqual(await answer(userId, 'close_advance', { claimId: sam.claimId }), {
    claimId: sam.claimId,
    closed: true,
  })
  const removed = await answer<{ refundsBecameIncomes: string[] }>(userId, 'manage_claims', {
    claimId: alex.claimId,
    action: 'remove',
  })
  assert.deepEqual(
    { ...removed, refundsBecameIncomes: removed.refundsBecameIncomes.toSorted() },
    { claimId: alex.claimId, removed: true, refundsBecameIncomes: incomes.toSorted() },
  )
  assert.deepEqual(await outstanding(userId), [])
  const { movements: refunds } = await answer<{ movements: Row[] }>(userId, 'list_movements', {
    advances: 'refunds',
  })
  assert.deepEqual(refunds, [])
  const { movements: writtenOff } = await answer<{ movements: { claims: { debtor: string }[] }[] }>(
    userId,
    'list_movements',
    { advances: 'written_off' },
  )
  assert.deepEqual(
    writtenOff.map(({ claims }) => claims.map(({ debtor }) => debtor)),
    [['Sam']],
  )
})

test('a claim nobody can reach is refused in words by each tool that takes one', async () => {
  const { userId } = await atTheShop()
  for (const [claimId, code] of [
    ['the one of Alex', 'invalid_input'],
    ['00000000-0000-4000-8000-000000000000', 'claim_not_found'],
  ] as const)
    for (const [tool, args] of ONE_CLAIM) {
      const reply = await call(userId, tool, { claimId, ...args })
      assert.deepEqual([reply.isError, reply.text, reply.code], [true, REFUSALS[code], code], tool)
    }
})

/** Every way a tool names one claim. */
const ONE_CLAIM = [
  ['close_advance', {}],
  ['manage_claims', { action: 'remove' }],
  ['manage_claims', { action: 'drop_plan' }],
  ['manage_claims', { action: 'plan', count: 2, firstDueOn: '2026-04-01' }],
  ['manage_claims', { action: 'plan', lines: [{ dueOn: '2026-04-01', amount: 30 }] }],
] as const

test('the claims and the movements of someone else are those that do not exist', async () => {
  const { userId, expense, alex, received } = await paidForTwo()
  const [refund] = await declaring(userId, [received(10, alex.claimId)])
  const read = async () => [await outstanding(userId), await movements(userId)]
  const before = await read()

  const other = await seedUser('user-2')
  const person = await contextFor(other)
  await createAccount(person, { name: 'Courant', behavior: 'payment', openedOn: '2026-01-01' })
  for (const name of ['Alex', 'Quincaillerie']) await createActor(person, { name })
  assert.deepEqual(await outstanding(other), [])
  for (const [tool, args] of ONE_CLAIM) {
    const reply = await call(other, tool, { claimId: alex.claimId, ...args })
    assert.deepEqual(
      [reply.isError, reply.code],
      [true, 'claim_not_found'],
      `${tool} ${JSON.stringify(args)}`,
    )
  }

  const own = received(5)
  const results = await declaring(other, [
    own,
    received(5, alex.claimId),
    { ...own, refundsMovementId: expense },
    own,
  ])
  assert.deepEqual(
    results.map(({ ok, error }) => error ?? ok),
    [true, REFUSALS.claim_not_found, REFUSALS.movement_not_found, true],
  )
  const income = results[0]?.movementId
  for (const [movement, args, code] of [
    [income, { claimId: alex.claimId }, 'claim_not_found'],
    [income, { refundsMovementId: expense }, 'movement_not_found'],
    [expense, { expectedRefunds: 'none' }, 'movement_not_found'],
    [refund?.movementId, { claimId: 'none' }, 'movement_not_found'],
    [refund?.movementId, { refundsMovementId: 'none' }, 'movement_not_found'],
  ] as const) {
    const reply = await call(other, 'fix_movement', { movement, action: 'correct', ...args })
    assert.deepEqual([reply.isError, reply.text], [true, REFUSALS[code]], JSON.stringify(args))
  }
  assert.deepEqual(await read(), before)
})

test('declare_movements records the lines around the refunds it refuses, and says why of each', async () => {
  const { userId, expense, alex, sam, received } = await paidForTwo()
  const results = await declaring(userId, [
    received(10, alex.claimId),
    received(20.01, alex.claimId),
    received(5, sam.claimId),
    received(5, 'the one of Alex'),
    { ...received(5, alex.claimId), refundsMovementId: 'the dinner' },
    received(20, alex.claimId),
    received(1, alex.claimId),
    { ...received(1), refundsMovementId: expense },
    received(1),
  ])
  assert.deepEqual(
    results.map(({ ok, error }) => error ?? ok),
    [
      true,
      REFUSALS.refund_above_share,
      REFUSALS.refund_other_debtor,
      REFUSALS.invalid_input,
      REFUSALS.invalid_input,
      true,
      REFUSALS.refund_above_share,
      REFUSALS.refund_above_share,
      true,
    ],
  )
})

test('fix_movement takes a refund off its claim, and the rest of it is corrected all the same', async () => {
  const { userId, expense, alex, received } = await paidForTwo()
  const [line] = await declaring(userId, [received(10, alex.claimId)])
  const movement = line?.movementId
  const fix = (args: object) =>
    answer<object>(userId, 'fix_movement', { movement, action: 'correct', ...args })
  const left = async () => (await outstanding(userId)).find(({ debtor }) => debtor === 'Alex')?.remaining
  assert.equal(await left(), 20)
  assert.deepEqual(await fix({ claimId: 'none', amount: 12, date: '2026-03-11' }), {
    ...{ movementId: movement, date: '2026-03-11', amount: 12, kind: 'income' },
  })
  assert.equal(await left(), 30)
  await fix({ refundsMovementId: expense })
  assert.equal(await left(), 18)
  await fix({ refundsMovementId: 'none' })
  assert.equal(await left(), 30)
})

test('list_outstanding_advances dates a purchase on a deferred card on the day it was made', async () => {
  const { userId, spent } = await atTheShop()
  const person = await contextFor(userId)
  const [account] = await listAccounts(person, {})
  await createCard(person, {
    ...{ name: 'Gold', accountId: account!.id, expiryMonth: '2099-01', debitMode: 'deferred' },
    ...{ statementDay: 25, debitDay: 27, statementShift: 'none', debitShift: 'none' },
  })
  const shared = { ...spent, card: 'Gold', expectedRefunds: [{ from: 'Alex', amount: 10 }] }
  await declaring(userId, [shared], true)
  const [row] = await answer<{ movements: { id: string; date: string }[] }>(userId, 'list_movements').then(
    (listed) => listed.movements,
  )
  assert.equal(row?.date, '2026-03-27')
  const [claim] = await outstanding(userId)
  assert.deepEqual(claim?.advancedOn, {
    movementId: row?.id,
    date: '2026-03-01',
    paidTo: 'Quincaillerie',
    paid: 30,
  })
})
