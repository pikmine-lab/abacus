import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  currenciesOf,
  groupCommitments,
  type ListedCommitment,
  listWithProgress,
  sortCommitments,
} from './listing.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'listing-owner'
const STRANGER = 'listing-stranger'

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, '0')}`
const CHECKING = id(1)
const JOINT = id(2)
const SHOP = id(3)
const CARD = id(4)
const THEIR_ACCOUNT = id(5)
const THEIR_SHOP = id(6)

const day = (text: string) => text as CalendarDate
const TODAY = day('2026-03-15')

async function empty(): Promise<void> {
  await inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })
}

beforeEach(async () => {
  await empty()
  await db()`delete from market.instrument`
  await db()
    .unsafe(`
      insert into auth_user (id, name, email, "emailVerified")
      values ('${OWNER}', 'owner', 'owner@test.local', true), ('${STRANGER}', 'stranger', 'stranger@test.local', true);
      insert into ledger.account (id, user_id, name, behavior) values
        ('${CHECKING}', '${OWNER}', 'Everyday', 'payment'), ('${JOINT}', '${OWNER}', 'Joint', 'payment'),
        ('${THEIR_ACCOUNT}', '${STRANGER}', 'Everyday', 'payment');
      insert into ledger.actor (id, user_id, name)
      values ('${SHOP}', '${OWNER}', 'Shop'), ('${THEIR_SHOP}', '${STRANGER}', 'Shop');
      insert into ledger.card (id, user_id, name, account_id, expiry_month, debit_mode)
      values ('${CARD}', '${OWNER}', 'Blue', '${CHECKING}', '2028-04-01', 'immediate');
    `)
    .simple()
})
after(async () => {
  await empty()
  await db()`delete from market.instrument`
  await closeDb()
})

/** A close of a currency in euros, as a declaration would have stored it. */
async function quote(code: string, price: string, quotedOn = '2026-03-13'): Promise<void> {
  const [pair] = await db()<{ id: string }[]>`
    insert into market.instrument (kind, price_source, price_source_ref, name, symbol, currency)
    values ('currency', 'yahoo', ${`${code}EUR=X`}, ${code}, ${code}, 'EUR')
    returning id
  `
  await db()`
    insert into market.instrument_price (instrument_id, quoted_on, price)
    values (${pair!.id}, ${quotedOn}, ${price})
  `
}

interface Declared {
  id?: string
  userId?: string
  amount?: string
  currency?: string
  periodUnit?: 'week' | 'month' | 'year'
  nextDueOn?: string
  accountId?: string
  cardId?: string
  cancelledOn?: string
}

let declared = 100

async function subscription(label: string, over: Declared = {}): Promise<string> {
  const row = over.id ?? id(++declared)
  const userId = over.userId ?? OWNER
  const theirs = userId === STRANGER
  await db()`
    insert into commitments.commitment (id, user_id, kind, label, actor_id, account_id, card_id, amount, currency,
                                        period_unit, next_due_on, cancelled_on)
    values (${row}, ${userId}, 'subscription', ${label}, ${theirs ? THEIR_SHOP : SHOP},
            ${over.accountId ?? (theirs ? THEIR_ACCOUNT : CHECKING)}, ${over.cardId ?? null}, ${over.amount ?? '10'},
            ${over.currency ?? 'EUR'}, ${over.periodUnit ?? 'month'}, ${over.nextDueOn ?? '2026-04-01'},
            ${over.cancelledOn ?? null})
  `
  return row
}

interface Line {
  dueOn: string
  amount: string
  paid?: boolean
}

/** A financing and its lines, its stored amount and day taken from the first line written, as older code did. */
async function financing(label: string, lines: Line[], over: Declared = {}): Promise<string> {
  const row = over.id ?? id(++declared)
  const next = lines.find((line) => !line.paid) ?? lines[0]!
  await db()`
    insert into commitments.commitment (id, user_id, kind, label, actor_id, account_id, card_id, amount, currency,
                                        period_unit, next_due_on, installments_total, total_amount)
    values (${row}, ${OWNER}, 'financing', ${label}, ${SHOP}, ${over.accountId ?? CHECKING}, ${over.cardId ?? null},
            ${next.amount}, ${over.currency ?? 'EUR'}, 'month', ${next.dueOn}, ${lines.length},
            ${lines.reduce((sum, line) => sum + Number(line.amount), 0)})
  `
  for (const [index, { dueOn, amount, paid }] of lines.entries()) {
    const movementId = paid ? id(++declared) : null
    if (movementId)
      await db()`
        insert into ledger.movement (id, user_id, happened_on, amount, source_account_id, target_actor_id)
        values (${movementId}, ${OWNER}, ${dueOn}, ${amount}, ${CHECKING}, ${SHOP})
      `
    await db()`
      insert into commitments.financing_installment (commitment_id, position, due_on, amount, movement_id)
      values (${row}, ${index + 1}, ${dueOn}, ${amount}, ${movementId})
    `
  }
  return row
}

const list = (opts: { activeOnly?: boolean; cardId?: string; on?: CalendarDate } = {}) =>
  listWithProgress(db(), OWNER, { on: TODAY, activeOnly: true, ...opts })

const labels = (listed: readonly ListedCommitment[]) => listed.map((c) => c.label)

test('a commitment is listed with its cost a month in euros, at the last rate stored', async () => {
  await quote('USD', '0.5')
  await subscription('Yearly', { amount: '240', periodUnit: 'year', nextDueOn: '2026-04-01' })
  await subscription('Foreign', { amount: '100', currency: 'USD', nextDueOn: '2026-04-02' })
  await subscription('Unpriced', { amount: '7', currency: 'CHF', nextDueOn: '2026-04-03' })
  await subscription('Theirs', { userId: STRANGER, currency: 'GBP' })

  assert.deepEqual(
    (await list()).map(({ label, amount, amountEur, monthlyEur, progress }) => ({
      label,
      amount,
      amountEur,
      monthlyEur,
      progress,
    })),
    [
      { label: 'Yearly', amount: '240.00', amountEur: '240.00', monthlyEur: '20.00', progress: null },
      { label: 'Foreign', amount: '100.00', amountEur: '50.00', monthlyEur: '50.00', progress: null },
      { label: 'Unpriced', amount: '7.00', amountEur: null, monthlyEur: null, progress: null },
    ],
  )
})

test('a commitment comes with the rate its euros were converted at, and none in euros or without one stored', async () => {
  await quote('USD', '0.5')
  await subscription('Euros')
  await subscription('Dollars', { amount: '100', currency: 'USD' })
  await subscription('Francs', { currency: 'CHF' })
  const rates = new Map((await list()).map(({ label, rate }) => [label, rate]))
  assert.deepEqual(rates.get('Dollars'), { from: 'USD', to: 'EUR', value: '0.50000000', on: '2026-03-13' })
  assert.deepEqual([rates.get('Euros'), rates.get('Francs')], [null, null])
})

test('the currencies are those of the commitments listed, whatever else is billed in', async () => {
  await subscription('Dollars', { currency: 'USD', cardId: CARD })
  await subscription('More dollars', { currency: 'USD' })
  await subscription('Francs', { currency: 'CHF' })
  await subscription('Euros')
  await subscription('Cancelled', { currency: 'SEK', cancelledOn: '2026-03-01' })
  await financing('Paid off', [{ dueOn: '2026-01-10', amount: '10', paid: true }], { currency: 'NOK' })
  await subscription('Theirs', { userId: STRANGER, currency: 'GBP' })

  const currencies = (more: { activeOnly?: boolean; cardId?: string }) =>
    currenciesOf(db(), OWNER, { on: TODAY, activeOnly: true, ...more })
  assert.deepEqual(await currencies({}), ['CHF', 'USD'])
  assert.deepEqual(await currencies({ cardId: CARD }), ['USD'])
  assert.deepEqual(await currencies({ activeOnly: false }), ['CHF', 'NOK', 'SEK', 'USD'])
})

test('a financing says what was paid, what remains, and its oldest line still due', async () => {
  await quote('USD', '0.5')
  await financing(
    'Sofa',
    [
      { dueOn: '2026-01-10', amount: '100.10', paid: true },
      { dueOn: '2026-05-10', amount: '150.00' },
      { dueOn: '2026-04-10', amount: '200.25' },
    ],
    { currency: 'USD' },
  )

  const [sofa] = await list()
  assert.deepEqual(sofa!.progress, {
    paid: 1,
    total: 3,
    paidAmount: '100.10',
    remainingDue: '350.25',
    remainingDueEur: '175.13',
    nextAmount: '200.25',
  })
  assert.deepEqual(
    [sofa!.amount, sofa!.nextDueOn, sofa!.amountEur, sofa!.monthlyEur],
    ['200.25', '2026-04-10', '100.13', '100.13'],
  )
})

test('a financing in the order of its days keeps the amount and the day it stores', async () => {
  const sofa = await financing('Sofa', [
    { dueOn: '2026-04-10', amount: '100' },
    { dueOn: '2026-05-10', amount: '100' },
  ])
  // A price written over the schedule, which only the AI could do.
  await db()`update commitments.commitment set amount = 120 where id = ${sofa}`

  const [listed] = await list()
  assert.deepEqual(
    [listed!.amount, listed!.nextDueOn, listed!.progress?.nextAmount],
    ['120.00', '2026-04-10', '100.00'],
  )
})

test('what is over leaves the active list, and a card shows what is billed to it', async () => {
  await subscription('Running', { cardId: CARD })
  await subscription('Stopped', { cancelledOn: '2026-03-01', cardId: CARD })
  await financing('Paid off', [{ dueOn: '2026-02-10', amount: '10', paid: true }])
  await subscription('Debited')

  assert.deepEqual(labels(await list()).toSorted(), ['Debited', 'Running'])
  assert.deepEqual(labels(await list({ activeOnly: false })).toSorted(), [
    'Debited',
    'Paid off',
    'Running',
    'Stopped',
  ])
  assert.deepEqual(labels(await list({ cardId: CARD })), ['Running'])
  const paidOff = (await list({ activeOnly: false })).find((c) => c.label === 'Paid off')!
  assert.deepEqual(
    [paidOff.settledOn, paidOff.nextDueOn, paidOff.progress],
    [
      '2026-02-10',
      '2026-02-10',
      {
        paid: 1,
        total: 1,
        paidAmount: '10.00',
        remainingDue: '0.00',
        remainingDueEur: '0.00',
        nextAmount: null,
      },
    ],
  )
})

test('equal keys keep one order, by name then id, whichever way the list runs and whatever was written last', async () => {
  const second = await subscription('Same', { id: id(12) })
  await subscription('Same', { id: id(11) })
  await subscription('Alpha', { id: id(13) })
  await financing('Beta', [{ dueOn: '2026-04-01', amount: '10' }], { id: id(14) })
  const expected = [id(13), id(14), id(11), id(12)]
  const ids = (listed: readonly ListedCommitment[]) => listed.map((c) => c.id)

  // An update moves a row to the end of its table.
  await db()`update commitments.commitment set judgment = 'essential' where id = ${second}`
  const listed = await list()
  assert.deepEqual(ids(listed), expected)
  for (const field of ['amount', 'monthly', 'next'] as const)
    for (const direction of ['asc', 'desc'] as const)
      assert.deepEqual(ids(sortCommitments(listed.toReversed(), { field, direction })), expected)
})

test('a list ranks on euros, and what was never priced ranks last', async () => {
  await quote('USD', '0.5')
  await subscription('Cheap', { amount: '5' })
  await subscription('Yearly', { amount: '240' })
  await subscription('Foreign', { amount: '100', currency: 'USD' })
  await subscription('Unpriced', { amount: '999', currency: 'CHF' })
  const listed = await list()

  assert.deepEqual(labels(sortCommitments(listed)), ['Yearly', 'Foreign', 'Cheap', 'Unpriced'])
  assert.deepEqual(labels(sortCommitments(listed, { field: 'monthly', direction: 'asc' })), [
    'Cheap',
    'Foreign',
    'Yearly',
    'Unpriced',
  ])
  assert.deepEqual(labels(sortCommitments(listed, { field: 'label', direction: 'asc' })), [
    'Cheap',
    'Foreign',
    'Unpriced',
    'Yearly',
  ])
})

test('commitments group by account then by what pays them, the heaviest first, each kind in its own order', async () => {
  await subscription('Cloud', { amount: '30', cardId: CARD })
  await subscription('Streaming', { amount: '10', cardId: CARD })
  await subscription('Power', { amount: '20' })
  await financing('Laptop', [{ dueOn: '2026-05-01', amount: '10' }], { cardId: CARD })
  await financing('Bike', [{ dueOn: '2026-04-01', amount: '5' }], { cardId: CARD })
  await subscription('Rent', { amount: '900', accountId: JOINT })
  await subscription('Unpriced', { currency: 'CHF', accountId: JOINT })

  const shape = (groups: ReturnType<typeof groupCommitments>) =>
    groups.map((account) => ({
      accountId: account.accountId,
      monthlyEur: account.monthlyEur,
      means: account.means.map((means) => ({
        cardId: means.cardId,
        monthlyEur: means.monthlyEur,
        subscriptions: [means.subscriptions.monthlyEur, labels(means.subscriptions.lines)],
        financings: [means.financings.monthlyEur, labels(means.financings.lines)],
      })),
    }))
  assert.deepEqual(shape(groupCommitments(await list())), [
    {
      accountId: JOINT,
      monthlyEur: '900.00',
      means: [
        {
          cardId: null,
          monthlyEur: '900.00',
          subscriptions: ['900.00', ['Rent', 'Unpriced']],
          financings: ['0.00', []],
        },
      ],
    },
    {
      accountId: CHECKING,
      monthlyEur: '75.00',
      means: [
        {
          cardId: CARD,
          monthlyEur: '55.00',
          subscriptions: ['40.00', ['Cloud', 'Streaming']],
          financings: ['15.00', ['Bike', 'Laptop']],
        },
        { cardId: null, monthlyEur: '20.00', subscriptions: ['20.00', ['Power']], financings: ['0.00', []] },
      ],
    },
  ])

  const byName = groupCommitments(await list(), {
    financings: { field: 'label', direction: 'desc' },
    subscriptions: { field: 'label', direction: 'desc' },
  })
  assert.deepEqual(labels(byName[1]!.means[0]!.subscriptions.lines), ['Streaming', 'Cloud'])
  assert.deepEqual(labels(byName[1]!.means[0]!.financings.lines), ['Laptop', 'Bike'])
})

test('accounts and means that cost the same keep one order, by the first of their names then id', async () => {
  await subscription('Beta', { accountId: CHECKING })
  await subscription('Alpha', { accountId: JOINT })
  await subscription('Gamma', { accountId: CHECKING, cardId: CARD })
  const listed = await list()

  for (const given of [listed, listed.toReversed()]) {
    const groups = groupCommitments(given)
    assert.deepEqual(
      groups.map((g) => g.accountId),
      [CHECKING, JOINT],
    )
  }
  // Checking holds two lines; with one each, the names decide.
  const even = groupCommitments(listed.filter((c) => c.label !== 'Gamma'))
  assert.deepEqual(
    even.map((g) => g.accountId),
    [JOINT, CHECKING],
  )
  assert.deepEqual(
    groupCommitments(listed)[0]!.means.map((m) => m.cardId),
    [null, CARD],
  )
})

test('financings rank on what remains to be paid of them, in euros', async () => {
  await quote('USD', '0.5')
  await financing('Sofa', [{ dueOn: '2026-04-01', amount: '100' }])
  await financing('Laptop', [{ dueOn: '2026-04-01', amount: '300' }], { currency: 'USD' })
  await financing('Unpriced', [{ dueOn: '2026-04-01', amount: '999' }], { currency: 'CHF' })
  await subscription('Power')

  assert.deepEqual(labels(sortCommitments(await list(), { field: 'remaining', direction: 'desc' })), [
    'Laptop',
    'Sofa',
    'Power',
    'Unpriced',
  ])
})

/** What `run` sends to the database, the driver's own type lookup aside. */
async function queriesOf(run: () => Promise<unknown>): Promise<number> {
  const { options } = db()
  const { debug } = options
  let sent = 0
  options.debug = (_connection, query) => {
    if (!query.includes('pg_catalog.pg_type')) sent += 1
  }
  try {
    await run()
    return sent
  } finally {
    options.debug = debug
  }
}

test('the list costs three queries for one commitment as for ten, whatever their currencies', async () => {
  const codes = ['USD', 'GBP', 'CHF', 'CAD', 'JPY', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK']
  for (const code of codes) await quote(code, '0.5')
  await financing('Financing 0', [{ dueOn: '2026-04-01', amount: '10' }], { currency: codes[0]! })
  assert.equal(await queriesOf(() => list()), 3)

  for (const [index, code] of codes.entries()) {
    await financing(`Financing ${index + 1}`, [{ dueOn: '2026-04-01', amount: '10' }], { currency: code })
    await subscription(`Subscription ${index}`, { currency: code })
  }
  assert.equal((await list()).length, 21)
  assert.equal(await queriesOf(() => list()), 3)
})
