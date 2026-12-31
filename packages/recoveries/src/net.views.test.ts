import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { type Engaged, occurrencesOf } from '@abacus/commitments'
import { addDays, type CalendarDate } from '@abacus/kernel'
import { settledMovements } from '@abacus/ledger'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { inTurn, type PaidOccurrence } from './attribution.ts'
import { type Net, type NetInput, netFrom } from './net.ts'

/*
 * The calculation against the six views it replaces: the same figures to the cent,
 * on data drawn at random. A seed draws the same data every time. Nothing here
 * reads the views any more but an image deployed before this module, which a roll
 * back serves again. This file goes with them, at step 6 of issue #192.
 */

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const SEEDS = [1, 2, 3, 4, 5]
const FINANCINGS = 150
const SUBSCRIPTIONS = 80
const EXPENSES = 60

const OWNER = 'views-owner'
const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, '0')}`
const CHECKING = id(1)
const SHOP = id(2)
const DEBTORS = [id(3), id(4), id(5)]

async function empty(): Promise<void> {
  await inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })
}
after(async () => {
  await empty()
  await closeDb()
})

/** Numbers that look random, the same for the same seed (mulberry32). */
function drawFrom(seed: number) {
  let state = seed
  const next = () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
  const between = (low: number, high: number) => low + Math.floor(next() * (high - low + 1))
  const hex = (digits: number) => Array.from({ length: digits }, () => between(0, 15).toString(16)).join('')
  return {
    between,
    chance: (percent: number) => next() * 100 < percent,
    shuffled: <T>(items: readonly T[]): T[] =>
      items
        .map((item) => ({ item, at: next() }))
        .toSorted((a, b) => a.at - b.at)
        .map(({ item }) => item),
    uuid: () => `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`,
  }
}

const START = '2026-01-01' as CalendarDate
const text = (cents: number) => (cents / 100).toFixed(2)

/** The data of one seed, written at once. */
async function draw(seed: number): Promise<void> {
  const { between, chance, shuffled, uuid } = drawFrom(seed)
  const commitments: object[] = []
  const lines: object[] = []
  const payments: object[] = []
  const shares: object[] = []
  const movements: object[] = []

  /** Money that moved on a day, counted from the start. Few days and few microseconds, so that many tie. */
  function move(
    cents: number,
    on: number,
    over: { income?: boolean } & Record<string, unknown> = {},
  ): string {
    const { income = false, ...columns } = over
    const movement = uuid()
    // On a deferred card, paid that day and debited later.
    const debited = !income && chance(20) ? on + between(1, 40) : null
    movements.push({
      id: movement,
      happened_on: addDays(START, debited ?? on),
      purchased_on: debited === null ? null : addDays(START, on),
      amount: text(cents),
      ghost: chance(12),
      created_at: `2026-06-01 08:00:00.00000${between(0, 9)}+00`,
      [income ? 'source_actor_id' : 'target_actor_id']: SHOP,
      [income ? 'target_account_id' : 'source_account_id']: CHECKING,
      ...columns,
    })
    return movement
  }

  /** What some people owe of something, and what each paid back: nothing, a part, or all of it. */
  function owe(
    of: { movement_id: string } | { commitment_id: string },
    cost: number,
    debtors: string[],
  ): void {
    let left = cost
    for (const debtor of debtors) {
      const owed = chance(20) ? left : between(1, Math.max(1, Math.floor(left / 2)))
      if (owed < 1) return
      left -= owed
      const share = uuid()
      shares.push({ id: share, ...of, per_occurrence: false, debtor_actor_id: debtor, amount: text(owed) })
      let due = owed
      for (let times = between(0, 3); times > 0 && due > 0; times--) {
        const back = chance(30) ? due : between(1, due)
        due -= back
        move(back, between(0, 200), { income: true, refunds_share_id: share })
      }
    }
  }

  /** A payment of a commitment. Corrected since, it may have become an income. */
  function pay(commitment: string, cents: number, on: number): string {
    const movement = move(cents, on, { commitment_id: commitment, income: chance(4) })
    payments.push({ movement_id: movement, commitment_id: commitment })
    return movement
  }

  const feed = (commitment: string, upTo: number) => {
    for (let times = between(1, 4); times > 0; times--)
      move(between(1, upTo), between(0, 200), { income: true, reserves_commitment_id: commitment })
  }
  const rule = (commitment: string, cents: number) =>
    shares.push({
      id: uuid(),
      commitment_id: commitment,
      per_occurrence: true,
      debtor_actor_id: DEBTORS[2],
      amount: text(Math.max(1, Math.floor(cents / 2))),
    })

  for (let made = 0; made < FINANCINGS; made++) {
    const commitment = uuid()
    const count = between(1, 9)
    const even = between(100, 40_000)
    const amounts = Array.from({ length: count }, () => (chance(60) ? even : between(1, 40_000)))
    const total = amounts.reduce((sum, cents) => sum + cents, 0)
    commitments.push({ id: commitment, kind: 'financing', amount: text(even), total_amount: text(total) })

    // Paid down the contract, or in any order; to the end, or not.
    const places = amounts.map((_, index) => index)
    const turns = chance(50) ? places : shuffled(places)
    const paid = turns.slice(0, chance(40) ? count : between(0, count))
    const perOccurrence = chance(25)
    const settledBy = new Map<number, string>()
    let on = between(0, 20)
    for (const place of paid) {
      const cents = chance(15) ? between(1, 40_000) : amounts[place]!
      const movement = pay(commitment, cents, on)
      settledBy.set(place, movement)
      if (perOccurrence && chance(70)) owe({ movement_id: movement }, cents, DEBTORS.slice(2))
      on += chance(25) ? 0 : between(1, 30)
    }
    // A payment that settles no line of the schedule.
    if (chance(6)) pay(commitment, between(1, 10_000), between(0, 200))
    for (const place of places)
      lines.push({
        commitment_id: commitment,
        position: place + 1,
        due_on: addDays(START, 30 * turns.indexOf(place)),
        amount: text(amounts[place]!),
        movement_id: settledBy.get(place) ?? null,
      })
    if (perOccurrence) rule(commitment, even)
    if (chance(60)) owe({ commitment_id: commitment }, total, DEBTORS.slice(0, between(1, 2)))
    if (chance(50)) feed(commitment, total)
  }

  for (let made = 0; made < SUBSCRIPTIONS; made++) {
    const commitment = uuid()
    const price = between(100, 10_000)
    const cancelled = chance(50) ? addDays(START, between(100, 200)) : null
    commitments.push({ id: commitment, kind: 'subscription', amount: text(price), cancelled_on: cancelled })
    const perOccurrence = chance(40)
    if (perOccurrence) rule(commitment, price)
    for (let month = 0, months = between(0, 10); month < months; month++) {
      const cents = chance(20) ? between(1, 10_000) : price
      const movement = pay(commitment, cents, chance(80) ? 20 * month : between(0, 200))
      if (perOccurrence && chance(80)) owe({ movement_id: movement }, cents, DEBTORS.slice(2))
    }
    if (chance(70)) feed(commitment, price * 4)
  }

  for (let made = 0; made < EXPENSES; made++) {
    const cents = between(1, 20_000)
    const expense = move(cents, between(0, 200))
    if (chance(80)) owe({ movement_id: expense }, cents, DEBTORS.slice(0, between(1, 3)))
  }

  await inTransaction(async (tx) => {
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
    await tx`insert into auth_user (id, name, email, "emailVerified") values (${OWNER}, 'owner', 'owner@test.local', true)`
    await tx`insert into ledger.account (id, user_id, name, behavior) values (${CHECKING}, ${OWNER}, 'Everyday', 'payment')`
    for (const actor of [SHOP, ...DEBTORS])
      await tx`insert into ledger.actor (id, user_id, name) values (${actor}, ${OWNER}, ${actor})`
    // As texts, which keep the microseconds the driver would drop.
    await tx`
      insert into commitments.commitment (id, user_id, kind, label, actor_id, account_id, amount, period_unit,
                                          next_due_on, total_amount, cancelled_on)
      select id, ${OWNER}, kind, 'drawn', ${SHOP}, ${CHECKING}, amount, 'month', ${START}, total_amount, cancelled_on
      from json_populate_recordset(null::commitments.commitment, ${JSON.stringify(commitments)}::text::json)
    `
    // A share points at the movement it is about, and a refund at its share.
    const drawn = JSON.stringify(movements)
    await tx`
      insert into ledger.movement (id, user_id, happened_on, purchased_on, amount, ghost, created_at, commitment_id,
                                   reserves_commitment_id, source_actor_id, target_actor_id, source_account_id,
                                   target_account_id)
      select id, ${OWNER}, happened_on, purchased_on, amount, ghost, created_at, commitment_id,
             reserves_commitment_id, source_actor_id, target_actor_id, source_account_id, target_account_id
      from json_populate_recordset(null::ledger.movement, ${drawn}::text::json)
    `
    await tx`
      insert into commitments.payment
      select * from json_populate_recordset(null::commitments.payment, ${JSON.stringify(payments)}::text::json)
    `
    await tx`
      insert into commitments.financing_installment (commitment_id, position, due_on, amount, movement_id)
      select commitment_id, position, due_on, amount, movement_id
      from json_populate_recordset(null::commitments.financing_installment, ${JSON.stringify(lines)}::text::json)
    `
    await tx`
      insert into advance_share (id, user_id, movement_id, commitment_id, per_occurrence, debtor_actor_id, amount)
      select id, ${OWNER}, movement_id, commitment_id, per_occurrence, debtor_actor_id, amount
      from json_populate_recordset(null::advance_share, ${JSON.stringify(shares)}::text::json)
    `
    await tx`
      update ledger.movement m set refunds_share_id = drawn.refunds_share_id
      from json_populate_recordset(null::ledger.movement, ${drawn}::text::json) drawn
      where drawn.id = m.id and drawn.refunds_share_id is not null
    `
    await tx`analyze ledger.movement, commitments.commitment, commitments.financing_installment, advance_share`
  })
}

/** What the module reads for the whole of a person. */
async function readInput(): Promise<NetInput> {
  const sql = db()
  const shares = await sql<NetInput['shares']>`
    select id, movement_id, commitment_id, per_occurrence, amount from advance_share where user_id = ${OWNER}
  `
  const refunds = await sql<NetInput['refunds']>`
    select id as movement_id, refunds_share_id as share_id from ledger.movement
    where user_id = ${OWNER} and refunds_share_id is not null
  `
  const fundings = await sql<NetInput['fundings']>`
    select id as movement_id, reserves_commitment_id as commitment_id from ledger.movement
    where user_id = ${OWNER} and reserves_commitment_id is not null
  `
  const all = await sql<{ id: string }[]>`select id from commitments.commitment where user_id = ${OWNER}`
  const engaged = await occurrencesOf(
    sql,
    OWNER,
    all.map((row) => row.id),
  )
  const named = [...refunds, ...fundings, ...[...engaged.values()].flatMap(({ occurrences }) => occurrences)]
  const movements = await settledMovements(
    sql,
    OWNER,
    named.map(({ movementId }) => movementId),
  )
  return { shares: [...shares], refunds: [...refunds], fundings: [...fundings], engaged, movements }
}

/** Figures by what they are about, each a row of one view: `<view> <id>`. */
type Figures = Map<string, string>
const figures = (view: string, rows: Iterable<[string, unknown[]]>): [string, string][] =>
  [...rows].map(([about, row]) => [`${view} ${about}`, JSON.stringify(row)])

/**
 * The rows of the six views. Those that say nothing came back are left out, as
 * the queries that read them do: a draw of zero, a release of zero.
 */
async function viewsSay(): Promise<Figures> {
  const sql = db()
  type Row = { about: string } & Record<string, unknown>
  const read = async (view: string, rows: Promise<Row[]>) =>
    figures(
      view,
      (await rows).map(({ about, ...row }) => [about, Object.values(row)]),
    )
  return new Map([
    ...(await read(
      'share_refund',
      sql<Row[]>`select movement_id as about, refunded, on_total, last_refunded_on from share_refund`,
    )),
    ...(await read(
      'reserve_draw',
      sql<Row[]>`select movement_id as about, drawn from reserve_draw where drawn > 0 or counted > 0`,
    )),
    ...(await read(
      'expense_refund',
      sql<
        Row[]
      >`select movement_id as about, refunded, counted, last_refunded_on, share_refunded, drawn from expense_refund`,
    )),
    ...(await read(
      'commitment_reserve',
      sql<
        Row[]
      >`select commitment_id as about, received, drawn, remaining, released_on from commitment_reserve`,
    )),
    ...(await read(
      'reserve_release',
      sql<Row[]>`select movement_id as about, released_on, released from reserve_release where released > 0`,
    )),
    ...(await read(
      'financing_coverage',
      sql<
        Row[]
      >`select commitment_id as about, covered, ahead, refunds_covered, refunds_ahead from financing_coverage`,
    )),
  ])
}

/** The same rows, as the calculation gives them. */
function netSays({ byMovement, reserves, coverages, releases }: Net): Figures {
  const returned = [...byMovement]
  return new Map([
    ...figures(
      'share_refund',
      returned
        .filter(([, r]) => r.ofShares !== null)
        .map(([about, r]) => [about, [r.ofShares, r.onTotal, r.lastRefundedOn]]),
    ),
    ...figures(
      'reserve_draw',
      returned.filter(([, r]) => r.drawn !== null).map(([about, r]) => [about, [r.drawn]]),
    ),
    ...figures(
      'expense_refund',
      returned.map(([about, r]) => [about, [r.refunded, r.counted, r.lastRefundedOn, r.ofShares, r.drawn]]),
    ),
    ...figures(
      'commitment_reserve',
      [...reserves].map(([about, r]) => [about, [r.received, r.drawn, r.remaining, r.releasedOn]]),
    ),
    ...figures(
      'reserve_release',
      releases.map((r) => [r.movementId, [r.releasedOn, r.released]]),
    ),
    ...figures(
      'financing_coverage',
      [...coverages].map(([about, c]) => [
        about,
        [c.covered, c.ahead, c.refunds?.covered ?? null, c.refunds?.ahead ?? null],
      ]),
    ),
  ])
}

/** The rows that are not the same on both sides, one that is missing included. */
const differing = (a: Figures, b: Figures) =>
  [...new Set([...a.keys(), ...b.keys()])].filter((row) => a.get(row) !== b.get(row))

/** The order the views attribute money in: down the contract, then as paid. */
const byContract = <T extends PaidOccurrence>(paid: readonly T[]) =>
  paid.toSorted((a, b) => (a.position ?? 0) - (b.position ?? 0) || a.rank - b.rank)

/** The commitments whose occurrences were paid in another order than the contract's. */
function paidOutOfOrder({ engaged, movements }: NetInput): Set<string> {
  const rank = new Map(movements.map((movement, index) => [movement.id, index]))
  const inOrder = ({ occurrences }: Engaged) => {
    const paid = occurrences.map((o) => ({ ...o, rank: rank.get(o.movementId)! }))
    return byContract(paid).every((occurrence, index) => occurrence === inTurn(paid)[index])
  }
  return new Set([...engaged.values()].filter((commitment) => !inOrder(commitment)).map((c) => c.id))
}

/** How many times each situation the calculation has to stand was drawn. */
async function situations(): Promise<Record<string, number>> {
  const [row] = await db()<[Record<string, number>]>`
    select
      (select count(*) from ledger.movement where ghost and refunds_share_id is not null)::int as ghost_refunds,
      (select count(*) from ledger.movement where ghost and reserves_commitment_id is not null)::int as ghost_fundings,
      (select count(*) from ledger.movement where purchased_on is not null and commitment_id is not null)::int
        as on_deferred_card,
      (select count(*) from commitments.financing_installment i join ledger.movement m on m.id = i.movement_id
       where m.amount <> i.amount)::int as paid_another_amount,
      (select count(*) from ledger.movement where kind = 'income' and commitment_id is not null)::int
        as became_an_income,
      (select count(*) from (select from advance_share where commitment_id is not null and not per_occurrence
                             group by commitment_id having count(*) > 1) s)::int as several_on_a_total,
      (select count(*) from advance_share s join ledger.movement m on m.id = s.movement_id
       where m.commitment_id is not null)::int as shares_of_an_occurrence,
      (select count(*) from commitment_reserve r join commitments.commitment c on c.id = r.commitment_id
       where c.kind = 'financing' and r.released_on is not null and r.remaining > 0)::int as paid_off_with_money_left,
      (select count(*) from commitment_reserve r join commitments.commitment c on c.id = r.commitment_id
       where c.kind = 'subscription' and r.released_on is not null and r.remaining > 0)::int
        as cancelled_with_money_left,
      (select count(*) from (select from ledger.movement where commitment_id is not null
                             group by commitment_id, coalesce(purchased_on, happened_on)
                             having count(*) > 1) s)::int as paid_the_same_day,
      (select count(*) from commitments.payment p join commitments.commitment c on c.id = p.commitment_id
       where c.kind = 'financing' and not exists (select from commitments.financing_installment i
                                                  where i.movement_id = p.movement_id))::int as settles_no_line
  `
  return row
}

for (const seed of SEEDS)
  test(`the calculation says what the six views say, to the cent (seed ${seed})`, async (t) => {
    await draw(seed)
    for (const [situation, times] of Object.entries(await situations()))
      assert.ok(times > 0, `nothing drawn for ${situation}`)
    const views = await viewsSay()
    const input = await readInput()
    t.diagnostic(`${views.size} rows compared, ${input.movements.length} movements read`)

    // In the order of the contract, on everything.
    assert.deepEqual(differing(netSays(netFrom(input, byContract)), views), [])

    // In the order of the payments, only the financings paid in another order than their contract differ.
    const outOfOrder = paidOutOfOrder(input)
    const commitmentOf = new Map([
      ...[...input.engaged].flatMap(([about, { occurrences }]) =>
        occurrences.map(({ movementId }): [string, string] => [movementId, about]),
      ),
      ...input.fundings.map(({ movementId, commitmentId }): [string, string] => [movementId, commitmentId]),
    ])
    const moved = differing(netSays(netFrom(input)), views).map((row) => {
      const about = row.split(' ')[1]!
      return commitmentOf.get(about) ?? about
    })
    assert.ok(moved.length > 0, 'no financing drawn where the two orders differ')
    for (const commitment of moved) {
      assert.ok(
        outOfOrder.has(commitment),
        `${commitment} was paid in the order of its contract, and differs`,
      )
      assert.equal(input.engaged.get(commitment)?.kind, 'financing')
    }

    // A cent more on the first installment of each claim, so on what is attributed before the
    // next ones, shows on some of those.
    const claimed = new Set(input.shares.flatMap((share) => (share.perOccurrence ? [] : share.commitmentId)))
    const purchases = [...input.engaged.values()].filter((commitment) => claimed.has(commitment.id))
    const firsts = new Set(purchases.map(({ occurrences }) => occurrences[0]?.movementId))
    const nexts = new Set(
      purchases.flatMap((c) => c.occurrences.slice(1).map((o) => `share_refund ${o.movementId}`)),
    )
    const movements = input.movements.map((m) =>
      firsts.has(m.id) ? { ...m, amount: (Number(m.amount) + 0.01).toFixed(2) } : m,
    )
    const seen = differing(netSays(netFrom({ ...input, movements }, byContract)), views)
    assert.ok(
      seen.some((row) => nexts.has(row)),
      'a cent off went unseen',
    )
  })
