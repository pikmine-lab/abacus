import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { linksOf, netOf, refundsAmong, returnedIncomes } from './reading.ts'
import { sharesOn } from './rows.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'reading-owner'
const STRANGER = 'reading-stranger'

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, '0')}`
const CHECKING = { [OWNER]: id(1), [STRANGER]: id(2) }
const SHOP = { [OWNER]: id(3), [STRANGER]: id(4) }
const FRIEND = { [OWNER]: id(5), [STRANGER]: id(6) }
type Person = keyof typeof CHECKING

async function empty(): Promise<void> {
  await inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })
}

let made = 0
beforeEach(async () => {
  made = 100
  await empty()
  for (const person of [OWNER, STRANGER] as const) {
    await db()`insert into auth_user (id, name, email, "emailVerified") values (${person}, 'someone', ${`${person}@test.local`}, true)`
    await db()`
      insert into ledger.account (id, user_id, name, behavior) values (${CHECKING[person]!}, ${person}, 'Everyday', 'payment')
    `
    await db()`
      insert into ledger.actor (id, user_id, name)
      values (${SHOP[person]!}, ${person}, 'Shop'), (${FRIEND[person]!}, ${person}, 'Friend')
    `
  }
})
after(async () => {
  await empty()
  await closeDb()
})

/*
 * What the tests read, written straight in the tables: the gestures that write
 * it are proven elsewhere. Each gives the id of what it wrote, and an id is
 * higher than those given before it.
 */

async function spent(amount: number, on: string, person: Person = OWNER): Promise<string> {
  const movement = id(++made)
  await db()`
    insert into ledger.movement (id, user_id, happened_on, amount, source_account_id, target_actor_id)
    values (${movement}, ${person}, ${on}, ${amount}, ${CHECKING[person]!}, ${SHOP[person]!})
  `
  return movement
}

async function came(amount: number, on: string, person: Person = OWNER): Promise<string> {
  const movement = id(++made)
  await db()`
    insert into ledger.movement (id, user_id, happened_on, amount, source_actor_id, target_account_id)
    values (${movement}, ${person}, ${on}, ${amount}, ${FRIEND[person]!}, ${CHECKING[person]!})
  `
  return movement
}

async function owed(
  amount: number,
  on: { movementId: string } | { commitmentId: string; perOccurrence?: boolean },
  person: Person = OWNER,
): Promise<string> {
  const share = id(++made)
  await db()`
    insert into recoveries.advance_share ${db()({
      id: share,
      userId: person,
      perOccurrence: false,
      debtorActorId: FRIEND[person]!,
      amount,
      ...on,
    })}
  `
  return share
}

async function paidBack(
  shareId: string,
  amount: number,
  on: string,
  person: Person = OWNER,
): Promise<string> {
  const movement = await came(amount, on, person)
  await db()`insert into recoveries.refund (movement_id, share_id) values (${movement}, ${shareId})`
  return movement
}

async function given(
  commitmentId: string,
  amount: number,
  on: string,
  person: Person = OWNER,
): Promise<string> {
  const movement = await came(amount, on, person)
  await db()`insert into recoveries.reserve_funding (movement_id, commitment_id) values (${movement}, ${commitmentId})`
  return movement
}

async function subscribed(person: Person = OWNER, cancelledOn: string | null = null): Promise<string> {
  const commitment = id(++made)
  await db()`
    insert into commitments.commitment (id, user_id, kind, label, actor_id, account_id, amount, period_unit, next_due_on, cancelled_on)
    values (${commitment}, ${person}, 'subscription', 'Gym', ${SHOP[person]!}, ${CHECKING[person]!}, 79, 'month', '2026-01-05', ${cancelledOn})
  `
  return commitment
}

/** A purchase in installments due on the first of each month from February, none paid yet. */
async function financed(installments: number, amount: number, person: Person = OWNER): Promise<string> {
  const commitment = id(++made)
  await db()`
    insert into commitments.commitment (id, user_id, kind, label, actor_id, account_id, amount, period_unit, next_due_on, installments_total, total_amount)
    values (${commitment}, ${person}, 'financing', 'Bike', ${SHOP[person]!}, ${CHECKING[person]!}, ${amount}, 'month', '2026-02-01', ${installments}, ${installments * amount})
  `
  for (let position = 1; position <= installments; position++)
    await db()`
      insert into commitments.financing_installment (commitment_id, position, due_on, amount)
      values (${commitment}, ${position}, ${`2026-${String(position + 1).padStart(2, '0')}-01`}, ${amount})
    `
  return commitment
}

/** Pays a commitment; on a financing, the installment at that place in the contract. */
async function pays(
  commitmentId: string,
  amount: number,
  on: string,
  { position, person = OWNER }: { position?: number; person?: Person } = {},
): Promise<string> {
  const movement = await spent(amount, on, person)
  await db()`insert into commitments.payment (movement_id, commitment_id) values (${movement}, ${commitmentId})`
  if (position)
    await db()`
      update commitments.financing_installment set movement_id = ${movement}
      where commitment_id = ${commitmentId} and position = ${position}
    `
  return movement
}

const net = (among?: Parameters<typeof netOf>[2]) => netOf(db(), OWNER, among)
const drawn = async (ids: string[]) => {
  const { byMovement } = await net()
  return ids.map((movement) => byMovement.get(movement)?.drawn ?? null)
}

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

test('an expense is net of what its shares brought, and of nothing still expected', async () => {
  const dinner = await spent(90, '2026-10-05')
  const share = await owed(60, { movementId: dinner })
  assert.equal((await net()).byMovement.has(dinner), false)

  await paidBack(share, 30, '2026-10-06')
  assert.deepEqual((await net()).byMovement.get(dinner), {
    refunded: '30.00',
    counted: '30.00',
    ofShares: '30.00',
    onTotal: null,
    lastRefundedOn: '2026-10-06',
    drawn: null,
  })
})

test('each occurrence draws its whole amount from the reserve, and the last one what is left', async () => {
  const gym = await subscribed()
  await given(gym, 400, '2026-01-02')
  const months: string[] = []
  for (let month = 1; month <= 7; month++) months.push(await pays(gym, 79, `2026-0${month}-05`))

  assert.deepEqual(await drawn(months), ['79.00', '79.00', '79.00', '79.00', '79.00', '5.00', null])
  assert.deepEqual((await net()).reserves.get(gym), {
    received: '400.00',
    drawn: '400.00',
    remaining: '0.00',
    releasedOn: null,
  })
})

test('the reserve comes after the share refunded per occurrence, and gives back what that refund frees', async () => {
  const gym = await subscribed()
  await owed(39.5, { commitmentId: gym, perOccurrence: true })
  await given(gym, 400, '2026-01-02')
  const january = await pays(gym, 79, '2026-01-05')
  const share = await owed(39.5, { movementId: january })

  // Nothing came back yet: the whole occurrence is drawn.
  assert.deepEqual(await drawn([january]), ['79.00'])
  assert.equal((await net()).reserves.get(gym)?.remaining, '321.00')

  await paidBack(share, 39.5, '2026-01-20')
  assert.deepEqual(await drawn([january]), ['39.50'])
  const { reserves, byMovement } = await net()
  assert.equal(reserves.get(gym)?.remaining, '360.50')
  assert.equal(byMovement.get(january)?.refunded, '79.00')
})

test('an occurrence of a subscription only draws from money arrived on its day', async () => {
  const gym = await subscribed()
  await given(gym, 100, '2026-01-02')
  const months: string[] = []
  for (let month = 1; month <= 3; month++) months.push(await pays(gym, 79, `2026-0${month}-05`))
  await given(gym, 200, '2026-03-20')
  months.push(await pays(gym, 79, '2026-04-05'))

  // March went without: the top-up does not reach back to it.
  assert.deepEqual(await drawn(months), ['79.00', '21.00', null, '79.00'])
})

test('a financing draws from its whole reserve, whenever the money came', async () => {
  const bike = await financed(3, 100)
  const paid = [
    await pays(bike, 100, '2026-02-01', { position: 1 }),
    await pays(bike, 100, '2026-03-01', { position: 2 }),
  ]
  await given(bike, 150, '2026-05-01')
  assert.deepEqual(await drawn(paid), ['100.00', '50.00'])
})

test('what is left goes back to the latest money received once the commitment is cancelled, and not before', async () => {
  const gym = await subscribed()
  await given(gym, 100, '2026-01-02')
  const topUp = await given(gym, 150, '2026-02-15')
  await pays(gym, 79, '2026-01-05')
  await pays(gym, 79, '2026-02-05')
  assert.deepEqual((await net()).releases, [])

  await db()`update commitments.commitment set cancelled_on = '2026-03-10' where id = ${gym}`
  // February drew the 21 left of January's money: the 150 came after it.
  const released = [{ movementId: topUp, releasedOn: '2026-03-10', released: '150.00' }]
  assert.deepEqual((await net()).releases, released)
  assert.deepEqual((await net({ commitmentIds: [gym] })).releases, released)
  const { remaining, releasedOn } = (await net()).reserves.get(gym)!
  assert.deepEqual([remaining, releasedOn], ['150.00', '2026-03-10'])
})

test('a financing paid off releases what its reserve holds beyond what it cost', async () => {
  const bike = await financed(2, 100)
  const gift = await given(bike, 250, '2026-01-15')
  await pays(bike, 100, '2026-02-01', { position: 1 })
  assert.deepEqual((await net()).releases, [])

  await pays(bike, 100, '2026-03-01', { position: 2 })
  assert.deepEqual((await net()).releases, [
    { movementId: gift, releasedOn: '2026-03-01', released: '50.00' },
  ])
  // It waits for no installment any more.
  assert.deepEqual((await net()).coverages.get(bike), { covered: '200.00', ahead: '0.00', refunds: null })
})

/** A bike of 400 in two installments, half of it claimed on its total. */
async function claimedBike() {
  const bike = await financed(2, 200)
  return { bike, claim: await owed(200, { commitmentId: bike }) }
}

/** What every net deducts from these payments. */
const deducted = async (paid: string[]) => {
  const { byMovement } = await net()
  return paid.map((movement) => byMovement.get(movement)?.refunded)
}

test('a refund landing after an installment gives back to the reserve what it covers of it', async () => {
  const { bike, claim } = await claimedBike()
  await given(bike, 400, '2026-01-15')
  const first = await pays(bike, 200, '2026-02-01', { position: 1 })

  // Nothing came back yet: the reserve pays the whole installment.
  let read = await net()
  assert.equal(read.reserves.get(bike)?.remaining, '200.00')
  assert.deepEqual(read.coverages.get(bike), {
    covered: '200.00',
    ahead: '200.00',
    refunds: { covered: '0.00', ahead: '0.00' },
  })

  // Half of it is paid back: the reserve only draws the rest.
  await paidBack(claim, 100, '2026-02-20')
  read = await net()
  assert.equal(read.reserves.get(bike)?.remaining, '300.00')
  assert.deepEqual(read.coverages.get(bike), {
    covered: '200.00',
    ahead: '300.00',
    refunds: { covered: '100.00', ahead: '0.00' },
  })
  assert.deepEqual(await deducted([first]), ['200.00'])
})

test('a refund beyond what the paid installments claim waits for the next one', async () => {
  const { bike, claim } = await claimedBike()
  const first = await pays(bike, 200, '2026-02-01', { position: 1 })
  await paidBack(claim, 150, '2026-02-20')
  assert.deepEqual((await net()).coverages.get(bike), {
    covered: '100.00',
    ahead: '50.00',
    refunds: { covered: '100.00', ahead: '50.00' },
  })
  assert.deepEqual(await deducted([first]), ['100.00'])

  const second = await pays(bike, 200, '2026-03-01', { position: 2 })
  assert.deepEqual(await deducted([first, second]), ['100.00', '50.00'])
})

test('a claim on the total that takes it all brings each installment to nothing in turn', async () => {
  const laptop = await financed(3, 100)
  const claim = await owed(300, { commitmentId: laptop })
  const first = await pays(laptop, 100, '2026-07-01', { position: 1 })
  await paidBack(claim, 50, '2026-07-10')
  await paidBack(claim, 50, '2026-08-10')
  await paidBack(claim, 50, '2026-08-20')
  const second = await pays(laptop, 100, '2026-08-01', { position: 2 })
  assert.deepEqual(await deducted([first, second]), ['100.00', '50.00'])
})

test('a financing nobody claims the total of, nor gave money for, has nothing covering it', async () => {
  const bike = await financed(2, 200)
  // A share per installment is no claim on the total.
  await owed(50, { commitmentId: bike, perOccurrence: true })
  await pays(bike, 200, '2026-02-01', { position: 1 })
  const { coverages, byMovement } = await net()
  assert.deepEqual([coverages.size, byMovement.size], [0, 0])
})

test('an occurrence asked for alone still counts what came back on those paid before it', async () => {
  const bike = await financed(2, 60)
  await given(bike, 60, '2026-01-15')
  const first = await pays(bike, 60, '2026-02-01', { position: 1 })
  const second = await pays(bike, 60, '2026-03-01', { position: 2 })
  await paidBack(await owed(40, { movementId: first }), 40, '2026-02-10')

  // The first one only draws the 20 its refund leaves: 40 stay for the second.
  const alone = await net({ movementIds: [second] })
  assert.equal(alone.byMovement.get(second)?.drawn, '40.00')
  assert.deepEqual(alone, await net())
})

test('an occurrence asked for alone still counts what came back on the total', async () => {
  const { bike, claim } = await claimedBike()
  await given(bike, 150, '2026-01-15')
  await pays(bike, 200, '2026-02-01', { position: 1 })
  const second = await pays(bike, 200, '2026-03-01', { position: 2 })
  await paidBack(claim, 120, '2026-02-10')

  // 100 of the 120 for the first one, which draws 100: 20 then 50 are left.
  const alone = await net({ movementIds: [second] })
  assert.deepEqual(
    [alone.byMovement.get(second)?.onTotal, alone.byMovement.get(second)?.drawn],
    ['20.00', '50.00'],
  )
  assert.deepEqual(alone, await net())
})

test('money goes to the payments in the order they were made, whichever is asked for', async () => {
  const bike = await financed(3, 60)
  // Paid out of the order of the contract, and entered out of the order of payment.
  const third = await pays(bike, 60, '2026-04-01', { position: 1 })
  const first = await pays(bike, 60, '2026-02-01', { position: 3 })
  const second = await pays(bike, 60, '2026-03-01', { position: 2 })
  await given(bike, 70, '2026-01-15')

  const whole = await net()
  assert.deepEqual(
    [first, second, third].map((movement) => whole.byMovement.get(movement)?.drawn ?? null),
    ['60.00', '10.00', null],
  )
  for (const movementIds of [[first], [second], [third], [third, first], [second, third, first]])
    assert.deepEqual(await net({ movementIds }), whole)
})

test('the latest of several refunds and of several gifts is the one that landed last, whichever was tied first', async () => {
  const dinner = await spent(90, '2026-02-01')
  const share = await owed(90, { movementId: dinner })
  await paidBack(share, 10, '2026-02-20')
  await paidBack(share, 10, '2026-02-10')
  const gym = await subscribed(OWNER, '2026-03-10')
  const latest = await given(gym, 30, '2026-02-15')
  await given(gym, 50, '2026-01-15')
  await pays(gym, 40, '2026-02-16')

  const whole = await net()
  assert.equal(whole.byMovement.get(dinner)?.lastRefundedOn, '2026-02-20')
  assert.deepEqual(whole.releases[0], { movementId: latest, releasedOn: '2026-03-10', released: '30.00' })
  assert.deepEqual(await net({ movementIds: [dinner], commitmentIds: [gym] }), whole)
})

test('a partial reading leaves out what it is not asked for, and gives the same figures for the rest', async () => {
  const dinner = await spent(90, '2026-02-01')
  await paidBack(await owed(30, { movementId: dinner }), 30, '2026-02-03')
  const lunch = await spent(40, '2026-02-02')
  await paidBack(await owed(20, { movementId: lunch }), 15, '2026-02-04')
  const gym = await subscribed()
  await given(gym, 100, '2026-01-02')
  const january = await pays(gym, 79, '2026-01-05')
  const { bike } = await claimedBike()
  const first = await pays(bike, 200, '2026-02-01', { position: 1 })
  const whole = await net()
  assert.deepEqual(new Set(whole.byMovement.keys()), new Set([dinner, lunch, january, first]))

  const part = await net({ movementIds: [dinner, january] })
  assert.deepEqual(
    part.byMovement,
    new Map([dinner, january].map((movement) => [movement, whole.byMovement.get(movement)!])),
  )
  assert.deepEqual(part.reserves, whole.reserves)
  assert.equal(part.coverages.size, 0)

  const byCommitment = await net({ commitmentIds: [bike] })
  assert.deepEqual(byCommitment.coverages, whole.coverages)
  assert.deepEqual([...byCommitment.byMovement.keys()], [first])

  for (const among of [{}, { movementIds: [] }, { movementIds: [], commitmentIds: [] }])
    assert.deepEqual(await net(among), {
      byMovement: new Map(),
      reserves: new Map(),
      coverages: new Map(),
      releases: [],
    })
})

/** One of each thing a person may have here. */
async function household(person: Person) {
  const dinner = await spent(90, '2026-02-01', person)
  const share = await owed(30, { movementId: dinner }, person)
  const refund = await paidBack(share, 10, '2026-02-03', person)
  const gym = await subscribed(person, '2026-03-10')
  const gift = await given(gym, 100, '2026-01-02', person)
  const january = await pays(gym, 79, '2026-01-05', { person })
  const bike = await financed(2, 200, person)
  const claim = await owed(200, { commitmentId: bike }, person)
  const onBike = await paidBack(claim, 50, '2026-02-10', person)
  const first = await pays(bike, 200, '2026-02-01', { position: 1, person })
  return { dinner, share, refund, gym, gift, january, bike, claim, onBike, first }
}

test('what someone else spent, owes or received is never read, whichever id is given', async () => {
  const theirs = await household(STRANGER)
  const movementIds = Object.values(theirs)
  const nothing = { byMovement: new Map(), reserves: new Map(), coverages: new Map(), releases: [] }
  assert.deepEqual(await net(), nothing)
  assert.deepEqual(await net({ movementIds, commitmentIds: [theirs.gym, theirs.bike] }), nothing)
  assert.deepEqual(await linksOf(db(), OWNER, movementIds), new Map())
  assert.deepEqual(await refundsAmong(db(), OWNER, [theirs.share, theirs.claim]), [])
  assert.deepEqual(await returnedIncomes(db(), OWNER), [])

  const mine = await household(OWNER)
  const { byMovement, reserves, coverages, releases } = await net({
    movementIds: [...movementIds, mine.dinner, mine.january],
    commitmentIds: [theirs.gym, theirs.bike, mine.bike],
  })
  assert.deepEqual(new Set(byMovement.keys()), new Set([mine.dinner, mine.january, mine.first]))
  assert.deepEqual([...reserves.keys()], [mine.gym])
  assert.deepEqual([...coverages.keys()], [mine.bike])
  assert.deepEqual(releases, [{ movementId: mine.gift, releasedOn: '2026-03-10', released: '21.00' }])
})

test('a movement says what it pays back, what it was received for and who owes a part of it', async () => {
  const { dinner, share, refund, gym, gift, january, bike, claim, onBike } = await household(OWNER)
  const plain = await spent(12, '2026-02-08')
  const none = {
    refundsShareId: null,
    reservesCommitmentId: null,
    refundsMovementId: null,
    refundsCommitmentId: null,
    shares: [],
  }
  const second = await owed(5, { movementId: january })
  assert.deepEqual(
    // Tied to nothing here, a movement is left out.
    await linksOf(db(), OWNER, [dinner, refund, gift, onBike, january, plain, id(0)]),
    new Map([
      [refund, { ...none, refundsShareId: share, refundsMovementId: dinner }],
      [onBike, { ...none, refundsShareId: claim, refundsCommitmentId: bike }],
      [gift, { ...none, reservesCommitmentId: gym }],
      [dinner, { ...none, shares: await sharesOn(db(), OWNER, { ids: [share] }) }],
      [january, { ...none, shares: await sharesOn(db(), OWNER, { ids: [second] }) }],
    ]),
  )
  assert.deepEqual(await linksOf(db(), OWNER, []), new Map())
})

test('the incomes that came back are named by the share they pay, or all at once', async () => {
  const { share, refund, gift, claim, onBike } = await household(OWNER)
  const again = await paidBack(share, 5, '2026-02-07')
  await came(2000, '2026-02-28')
  const running = await given(await subscribed(), 10, '2026-02-01')

  assert.deepEqual((await refundsAmong(db(), OWNER, [share])).toSorted(), [refund, again])
  assert.deepEqual((await refundsAmong(db(), OWNER, [claim, share])).toSorted(), [refund, onBike, again])
  assert.deepEqual(await refundsAmong(db(), OWNER, []), [])
  // The gift was received for a commitment cancelled since.
  assert.deepEqual((await returnedIncomes(db(), OWNER)).toSorted(), [refund, gift, onBike, again, running])
})

test('no reading asks more of the database for ten times as many rows', async () => {
  const first = await household(OWNER)
  const costs = async (movementIds: string[], commitmentIds: string[], shareIds: string[]) => [
    await queriesOf(() => net()),
    await queriesOf(() => net({ movementIds })),
    await queriesOf(() => net({ movementIds, commitmentIds })),
    await queriesOf(() => linksOf(db(), OWNER, movementIds)),
    await queriesOf(() => refundsAmong(db(), OWNER, shareIds)),
    await queriesOf(() => returnedIncomes(db(), OWNER)),
  ]
  const expected = [6, 6, 6, 6, 1, 2]
  assert.deepEqual(await costs([first.dinner, first.first], [first.gym], [first.share]), expected)

  const all = [first]
  for (let times = 1; times < 10; times++) all.push(await household(OWNER))
  assert.deepEqual(
    await costs(
      all.flatMap((one) => [one.dinner, one.first]),
      all.map(({ gym }) => gym),
      all.map(({ share }) => share),
    ),
    expected,
  )
})
