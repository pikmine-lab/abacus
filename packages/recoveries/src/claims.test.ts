import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { listWithProgress } from '@abacus/commitments'
import type { CalendarDate } from '@abacus/kernel'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { claimsAmong, expectedBack, openClaims, owedInAll } from './claims.ts'
import { sharesOn } from './rows.ts'
import { ADVANCE_FILTERS, claimState } from './vocabulary.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'claims-owner'
const STRANGER = 'claims-stranger'

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, '0')}`
const CHECKING = id(1)
const JOINT = id(2)
const THEIR_CHECKING = id(3)
const SHOP = id(4)
const LEA = id(5)
const MARC = id(6)
const THEIR_FRIEND = id(7)

const day = (text: string) => text as CalendarDate
const TODAY = day('2026-03-15')

async function empty(): Promise<void> {
  await inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user, market.instrument cascade`
  })
}

let made = 0
beforeEach(async () => {
  made = 100
  await empty()
  await db()
    .unsafe(`
      insert into auth_user (id, name, email, "emailVerified")
      values ('${OWNER}', 'owner', 'owner@test.local', true), ('${STRANGER}', 'stranger', 'stranger@test.local', true);
      insert into ledger.account (id, user_id, name, behavior) values
        ('${CHECKING}', '${OWNER}', 'Everyday', 'payment'), ('${JOINT}', '${OWNER}', 'Joint', 'payment'),
        ('${THEIR_CHECKING}', '${STRANGER}', 'Everyday', 'payment');
      insert into ledger.actor (id, user_id, name) values
        ('${SHOP}', '${OWNER}', 'Shop'), ('${LEA}', '${OWNER}', 'Lea'), ('${MARC}', '${OWNER}', 'Marc'),
        ('${THEIR_FRIEND}', '${STRANGER}', 'Friend');
    `)
    .simple()
})
after(async () => {
  await empty()
  await closeDb()
})

/*
 * What the tests read, written straight in the tables: the gestures that write
 * it are proven elsewhere. Each gives the id of what it wrote.
 */

interface Expense {
  on?: string
  /** With a deferred card, the day it was bought: `on` is then the day of the debit. */
  purchasedOn?: string
  accountId?: string
}

async function spent(amount: number, { on = '2026-02-05', purchasedOn, accountId }: Expense = {}) {
  const movement = id(++made)
  await db()`
    insert into ledger.movement (id, user_id, happened_on, purchased_on, amount, source_account_id, target_actor_id)
    values (${movement}, ${OWNER}, ${on}, ${purchasedOn ?? null}, ${amount}, ${accountId ?? CHECKING}, ${SHOP})
  `
  return movement
}

interface Owed {
  movementId?: string
  commitmentId?: string
  perOccurrence?: boolean
  debtorActorId?: string
  closed?: boolean
}

/** Stated one microsecond after the one before it. */
async function owed(amount: number, of: Owed): Promise<string> {
  const share = id(++made)
  const statedAt = `2026-02-01 08:00:00.${String(made).padStart(6, '0')}+00`
  await db()`
    insert into recoveries.advance_share ${db()({ id: share, userId: OWNER, debtorActorId: LEA, amount, ...of })}
  `
  await db()`update recoveries.advance_share set created_at = ${statedAt}::text::timestamptz where id = ${share}`
  return share
}

async function paidBack(shareId: string, amount: number, on = '2026-02-20'): Promise<string> {
  const movement = id(++made)
  await db()`
    insert into ledger.movement (id, user_id, happened_on, amount, source_actor_id, target_account_id)
    values (${movement}, ${OWNER}, ${on}, ${amount}, ${LEA}, ${CHECKING})
  `
  await db()`insert into recoveries.refund (movement_id, share_id) values (${movement}, ${shareId})`
  return movement
}

async function planned(shareId: string, ...lines: [dueOn: string, amount: number][]): Promise<void> {
  for (const [index, [dueOn, amount]] of lines.entries())
    await db()`
      insert into recoveries.advance_share_installment (share_id, position, due_on, amount)
      values (${shareId}, ${index + 1}, ${dueOn}, ${amount})
    `
}

async function committed(over: Record<string, unknown> = {}): Promise<string> {
  const commitment = id(++made)
  await db()`
    insert into commitments.commitment ${db()({
      id: commitment,
      userId: OWNER,
      kind: 'subscription',
      label: `Subscription ${made}`,
      actorId: SHOP,
      accountId: CHECKING,
      amount: 100,
      periodUnit: 'month',
      periodCount: 1,
      nextDueOn: '2026-04-01',
      ...over,
    })}
  `
  return commitment
}

const laptop = () =>
  committed({
    kind: 'financing',
    label: 'Laptop',
    installmentsTotal: 3,
    totalAmount: 300,
    nextDueOn: '2026-02-10',
  })

/** An expense of someone else, half of it paid back by their friend; the ids of all of it. */
async function theirs(): Promise<string[]> {
  const [dinner, share, back] = [id(++made), id(++made), id(++made)]
  await db()`
    insert into ledger.movement (id, user_id, happened_on, amount, source_account_id, target_actor_id)
    values (${dinner}, ${STRANGER}, '2026-02-01', 30, ${THEIR_CHECKING}, ${THEIR_FRIEND})
  `
  await db()`
    insert into recoveries.advance_share (id, user_id, movement_id, debtor_actor_id, amount)
    values (${share}, ${STRANGER}, ${dinner}, ${THEIR_FRIEND}, 30)
  `
  await db()`
    insert into ledger.movement (id, user_id, happened_on, amount, source_actor_id, target_account_id)
    values (${back}, ${STRANGER}, '2026-02-02', 15, ${THEIR_FRIEND}, ${THEIR_CHECKING})
  `
  await db()`insert into recoveries.refund (movement_id, share_id) values (${back}, ${share})`
  return [dinner, share, back]
}

const claims = (on = TODAY) => openClaims(db(), OWNER, on)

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

test('a bill shared by several people is one claim each, which closes on its own', async () => {
  const dinner = await spent(90)
  const lea = await owed(30, { movementId: dinner })
  const marc = await owed(30, { movementId: dinner, debtorActorId: MARC })
  assert.deepEqual(
    (await claims()).map((c) => [c.id, c.debtorActorId, c.remaining]),
    [
      [lea, LEA, '30.00'],
      [marc, MARC, '30.00'],
    ],
  )

  await paidBack(lea, 30)
  await paidBack(marc, 12.5)
  const [left, ...none] = await claims()
  assert.deepEqual([left?.id, left?.refunded, left?.remaining, none], [marc, '12.50', '17.50', []])
})

test('a claim is owed its share and not the whole expense, on the account that paid', async () => {
  const dinner = await spent(120, { accountId: JOINT })
  const share = await owed(90, { movementId: dinner })
  const [claim] = await claims()
  assert.equal(claim?.movement?.id, dinner)
  assert.equal(claim?.movement?.amount, '120.00')
  const { movement, ...said } = claim!
  assert.deepEqual(said, {
    id: share,
    movementId: dinner,
    commitmentId: null,
    perOccurrence: false,
    debtorActorId: LEA,
    amount: '90.00',
    closed: false,
    refunded: '0.00',
    lastRefundedOn: null,
    remaining: '90.00',
    commitment: null,
    accountId: JOINT,
    plan: [],
    nextDue: null,
    late: '0.00',
  })

  // Settled at the share: the remaining 30 was never owed.
  await paidBack(share, 90)
  assert.deepEqual(await claims(), [])
})

test('a claim on the total of a financing says what is left of it, whatever was paid of the installments', async () => {
  const bought = await laptop()
  const claim = await owed(300, { commitmentId: bought })
  await paidBack(claim, 100)
  await paidBack(claim, 50)
  const [left] = await claims()
  assert.deepEqual(
    [left?.commitment?.id, left?.commitment?.label, left?.movement, left?.remaining, left?.accountId],
    [bought, 'Laptop', null, '150.00', CHECKING],
  )
})

test('neither what is written off, nor back in full, nor a rule for each occurrence is awaited', async () => {
  const phone = await committed()
  await owed(10, { commitmentId: phone, perOccurrence: true })
  await owed(10, { movementId: await spent(20), closed: true })
  await paidBack(await owed(10, { movementId: await spent(20) }), 10)
  // More than was owed came back.
  await paidBack(await owed(10, { movementId: await spent(20) }), 12)
  assert.deepEqual(await claims(), [])

  const occurrence = await owed(10, { movementId: await spent(100) })
  assert.deepEqual(
    (await claims()).map((c) => c.id),
    [occurrence],
  )
})

test('what is still owed in all adds up what is left of each claim still awaited', async () => {
  assert.equal(owedInAll(await claims()), '0.00')

  await paidBack(await owed(100.1, { movementId: await spent(120) }), 0.2)
  await owed(0.2, { movementId: await spent(20) })
  await owed(300, { commitmentId: await laptop() })
  // More than was owed came back: nobody owes less than nothing.
  await paidBack(await owed(10, { movementId: await spent(20) }), 12)
  await owed(50, { movementId: await spent(60), closed: true })
  await theirs()
  assert.equal(owedInAll(await claims()), '400.10')
})

test('the oldest claims come first, by the day of the purchase or of the next installment, then as stated', async () => {
  // The day of the purchase counts, not that of its debit.
  const card = await owed(1, { movementId: await spent(10, { on: '2026-03-05', purchasedOn: '2026-02-08' }) })
  const onLaptop = await owed(2, { commitmentId: await laptop() })
  const shared = await spent(10, { on: '2026-02-09' })
  const second = await owed(3, { movementId: shared, debtorActorId: MARC })
  const third = await owed(4, { movementId: shared })
  const oldest = await owed(5, { movementId: await spent(10, { on: '2026-02-01' }) })
  // Stated before the others of its day, whatever its id.
  await db()`update recoveries.advance_share set created_at = '2026-01-01' where id = ${third}`

  assert.deepEqual(
    (await claims()).map((c) => c.id),
    [oldest, card, third, second, onLaptop],
  )
})

test('a claim is late, and lands on the account in force, on the day it is read for', async () => {
  const bought = await laptop()
  const claim = await owed(300, { commitmentId: bought })
  await planned(claim, ['2026-11-01', 100], ['2026-12-01', 100], ['2027-01-01', 100])
  await db()`
    insert into commitments.commitment_event (commitment_id, occurred_on, type, account_id)
    values (${bought}, '2026-11-01', 'account_changed', ${JOINT})
  `
  const read = async (on: string) => {
    const [found] = await claims(day(on))
    return [found?.late, found?.nextDue, found?.accountId]
  }
  assert.deepEqual(await read('2026-10-31'), ['0.00', { dueOn: '2026-11-01', amount: '100.00' }, CHECKING])
  assert.deepEqual(await read('2026-11-01'), ['100.00', { dueOn: '2026-11-01', amount: '100.00' }, JOINT])

  // What came back covers the plan from its first line on.
  await paidBack(claim, 130)
  assert.deepEqual(await read('2026-12-01'), ['70.00', { dueOn: '2026-12-01', amount: '70.00' }, JOINT])
  assert.deepEqual((await claims())[0]?.plan, [
    { dueOn: '2026-11-01', amount: '100.00' },
    { dueOn: '2026-12-01', amount: '100.00' },
    { dueOn: '2027-01-01', amount: '100.00' },
  ])
})

test('the expenses are selected on where their claims stand together, and the refunds on their own', async () => {
  const open = await spent(90)
  await paidBack(await owed(30, { movementId: open }), 30)
  await owed(30, { movementId: open, debtorActorId: MARC })
  const settled = await spent(90)
  // Closed, and back in full all the same.
  const back = await paidBack(await owed(30, { movementId: settled, closed: true }), 30)
  const writtenOff = await spent(90)
  await owed(30, { movementId: writtenOff, closed: true })
  await paidBack(await owed(30, { movementId: writtenOff, debtorActorId: MARC }), 30)
  // Neither an expense nobody owes on, nor a claim on a total, is in any state.
  await spent(15)
  const onTotal = await paidBack(await owed(300, { commitmentId: await laptop() }), 20)
  await theirs()

  const among = async (filter: (typeof ADVANCE_FILTERS)[number]) => await claimsAmong(db(), OWNER, filter)
  assert.deepEqual(await among('open'), [open])
  assert.deepEqual(await among('settled'), [settled])
  assert.deepEqual(await among('written_off'), [writtenOff])
  const refunds = await among('refunds')
  assert.equal(refunds.length, 4)
  assert.ok([back, onTotal].every((movement) => refunds.includes(movement)))

  for (const state of ADVANCE_FILTERS.filter((filter) => filter !== 'refunds'))
    for (const movementId of await among(state))
      assert.equal(claimState(await sharesOn(db(), OWNER, { movementIds: [movementId] })), state)
})

test('what someone else is owed is never read', async () => {
  await theirs()
  assert.deepEqual(await claims(), [])
  for (const filter of ADVANCE_FILTERS) assert.deepEqual(await claimsAmong(db(), OWNER, filter), [])
  assert.equal((await openClaims(db(), STRANGER, TODAY)).length, 1)
  assert.equal((await claimsAmong(db(), STRANGER, 'open')).length, 1)
})

/** The commitments of the person as a list reads them on a day, and what their shares should bring back. */
async function expected(on = TODAY) {
  const listed = await listWithProgress(db(), OWNER, { on, activeOnly: false })
  return expectedBack(listed, await sharesOn(db(), OWNER, { commitmentIds: listed.map((c) => c.id) }))
}

test('what is expected back adds up the shares of each occurrence, over a month, on what still runs', async () => {
  const each = (commitmentId: string, amount: number, debtorActorId = LEA) =>
    owed(amount, { commitmentId, perOccurrence: true, debtorActorId })
  const phone = await committed({ amount: 90, periodCount: 3 })
  await each(phone, 20)
  await each(phone, 40.5, MARC)
  const music = await committed({ amount: 10 })
  await each(music, 5)
  const alone = await committed({ amount: 30 })
  const gone = await committed({ amount: 30, cancelledOn: '2026-03-01' })
  await each(gone, 15)
  // A claim on the total comes back on its own plan: nothing of it is a month's.
  const bought = await laptop()
  await owed(300, { commitmentId: bought })

  const paidOff = await committed({ kind: 'financing', installmentsTotal: 1, totalAmount: 100 })
  await each(paidOff, 8)
  await db()`
    insert into commitments.financing_installment (commitment_id, position, due_on, amount, movement_id)
    values (${paidOff}, 1, '2026-02-05', 100, ${await spent(100)})
  `

  const { byId, monthly } = await expected()
  assert.deepEqual(
    byId,
    new Map([
      [phone, { each: '60.50', monthly: '20.17' }],
      [music, { each: '5.00', monthly: '5.00' }],
      [alone, { each: null, monthly: null }],
      [gone, { each: '15.00', monthly: '15.00' }],
      [bought, { each: null, monthly: null }],
      [paidOff, { each: '8.00', monthly: '8.00' }],
    ]),
  )
  assert.equal(monthly, '25.17')
  assert.deepEqual(expectedBack([], []), { byId: new Map(), monthly: '0.00' })
})

test('a share in another currency is worth the rate its commitment was listed at, and nothing without one', async () => {
  const cloud = await committed({ currency: 'CHF' })
  await owed(50, { commitmentId: cloud, perOccurrence: true })
  await db()`
    with pair as (
      insert into market.instrument (kind, price_source, price_source_ref, name, symbol, currency)
      values ('currency', 'yahoo', 'CHFEUR=X', 'CHF', 'CHF', 'EUR') returning id
    )
    insert into market.instrument_price (instrument_id, quoted_on, price)
    select id, day::date, price from pair, (values ('2026-03-10', 0.5), ('2026-03-20', 0.8)) v (day, price)
  `
  const worth = async (on: string) => {
    const { byId, monthly } = await expected(day(on))
    return [byId.get(cloud)?.each, byId.get(cloud)?.monthly, monthly]
  }
  assert.deepEqual(await worth('2026-03-15'), ['25.00', '25.00', '25.00'])
  assert.deepEqual(await worth('2026-03-20'), ['40.00', '40.00', '40.00'])
  assert.deepEqual(await worth('2026-03-09'), [null, null, '0.00'])
})

test('no reading asks more of the database for ten times as many claims', async () => {
  const advance = async () => {
    const share = await owed(30, { movementId: await spent(90) })
    await paidBack(share, 10)
    await planned(share, ['2026-03-01', 30])
    await owed(300, { commitmentId: await laptop() })
  }
  const costs = async () => {
    const counts = [await queriesOf(() => claims())]
    for (const filter of ADVANCE_FILTERS) counts.push(await queriesOf(() => claimsAmong(db(), OWNER, filter)))
    return counts
  }
  await advance()
  assert.deepEqual(await costs(), [7, 4, 4, 4, 1])
  for (let times = 1; times < 10; times++) await advance()
  assert.equal((await claims()).length, 20)
  assert.deepEqual(await costs(), [7, 4, 4, 4, 1])
})
