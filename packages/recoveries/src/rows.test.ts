import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { closeDb, db, type Executor, inTransaction, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { holdShares, plansOf, restoreLinks, shareOf, sharesOn } from './rows.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'recoveries-owner'
const STRANGER = 'recoveries-stranger'

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, '0')}`
const MISSING = id(0)
const CHECKING = id(1)
const THEIR_CHECKING = id(2)
const SHOP = id(3)
const FRIEND = id(4)
const EMPLOYER = id(5)
const THEIR_FRIEND = id(6)
const SOFA = id(11)
const PHONE = id(12)
const THEIR_PHONE = id(13)
const DINNER = id(21)
const TRAIN = id(22)
const THEIR_DINNER = id(23)
// The share entered first has the highest id: an order by id is not the order they were stated in.
const FRIEND_ON_DINNER = id(39)
const EMPLOYER_ON_DINNER = id(31)
const FRIEND_ON_SOFA = id(32)
const EMPLOYER_ON_PHONE = id(33)
const THEIR_SHARE = id(34)
const FIRST_BACK = id(41)
const GHOST_BACK = id(42)
const SOFA_BACK = id(43)
const SALARY = id(44)
const THEIR_BACK = id(45)

const day = (text: string) => text as CalendarDate

async function empty(): Promise<void> {
  await inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })
}

beforeEach(async () => {
  await empty()
  await db()
    .unsafe(`
      insert into auth_user (id, name, email, "emailVerified")
      values ('${OWNER}', 'owner', 'owner@test.local', true), ('${STRANGER}', 'stranger', 'stranger@test.local', true);
      insert into ledger.account (id, user_id, name, behavior) values
        ('${CHECKING}', '${OWNER}', 'Everyday', 'payment'), ('${THEIR_CHECKING}', '${STRANGER}', 'Everyday', 'payment');
      insert into ledger.actor (id, user_id, name) values
        ('${SHOP}', '${OWNER}', 'Shop'), ('${FRIEND}', '${OWNER}', 'Friend'), ('${EMPLOYER}', '${OWNER}', 'Employer'),
        ('${THEIR_FRIEND}', '${STRANGER}', 'Friend');
      insert into commitments.commitment (id, user_id, kind, label, actor_id, account_id, amount, period_unit,
                                          next_due_on, installments_total, total_amount) values
        ('${SOFA}', '${OWNER}', 'financing', 'Sofa', '${SHOP}', '${CHECKING}', 100, 'month', '2026-03-10', 2, 200),
        ('${PHONE}', '${OWNER}', 'subscription', 'Phone', '${SHOP}', '${CHECKING}', 20, 'month', '2026-03-01', null, null),
        ('${THEIR_PHONE}', '${STRANGER}', 'subscription', 'Phone', '${THEIR_FRIEND}', '${THEIR_CHECKING}', 20, 'month', '2026-03-01', null, null);
      insert into ledger.movement (id, user_id, happened_on, amount, source_account_id, target_actor_id) values
        ('${DINNER}', '${OWNER}', '2026-02-01', 90, '${CHECKING}', '${SHOP}'),
        ('${TRAIN}', '${OWNER}', '2026-02-02', 50, '${CHECKING}', '${SHOP}'),
        ('${THEIR_DINNER}', '${STRANGER}', '2026-02-01', 30, '${THEIR_CHECKING}', '${THEIR_FRIEND}');
      insert into recoveries.advance_share (id, user_id, movement_id, commitment_id, per_occurrence, debtor_actor_id, amount, closed, created_at) values
        ('${FRIEND_ON_DINNER}', '${OWNER}', '${DINNER}', null, false, '${FRIEND}', 30.1, false, '2026-02-01 08:00:00.000001+00'),
        ('${EMPLOYER_ON_DINNER}', '${OWNER}', '${DINNER}', null, false, '${EMPLOYER}', 20, true, '2026-02-01 08:00:00.000002+00'),
        ('${FRIEND_ON_SOFA}', '${OWNER}', null, '${SOFA}', false, '${FRIEND}', 100, false, '2026-02-01 08:00:00.000003+00'),
        ('${EMPLOYER_ON_PHONE}', '${OWNER}', null, '${PHONE}', true, '${EMPLOYER}', 10, false, '2026-02-01 08:00:00.000004+00'),
        ('${THEIR_SHARE}', '${STRANGER}', '${THEIR_DINNER}', null, false, '${THEIR_FRIEND}', 30, false, '2026-02-01 08:00:00.000005+00');
      insert into recoveries.advance_share_installment (share_id, position, due_on, amount) values
        ('${FRIEND_ON_DINNER}', 2, '2026-03-01', 20.1), ('${FRIEND_ON_DINNER}', 1, '2026-04-01', 10),
        ('${FRIEND_ON_SOFA}', 1, '2026-05-01', 100), ('${THEIR_SHARE}', 1, '2026-05-01', 30);
      insert into ledger.movement (id, user_id, happened_on, amount, ghost, source_actor_id, target_account_id) values
        ('${FIRST_BACK}', '${OWNER}', '2026-02-20', 10.05, false, '${FRIEND}', '${CHECKING}'),
        ('${GHOST_BACK}', '${OWNER}', '2026-02-10', 5.2, true, '${FRIEND}', '${CHECKING}'),
        ('${SOFA_BACK}', '${OWNER}', '2026-02-12', 60, false, '${FRIEND}', '${CHECKING}'),
        ('${SALARY}', '${OWNER}', '2026-01-31', 2000, false, '${EMPLOYER}', '${CHECKING}'),
        ('${THEIR_BACK}', '${STRANGER}', '2026-02-03', 12, false, '${THEIR_FRIEND}', '${THEIR_CHECKING}');
      insert into recoveries.refund (movement_id, share_id) values
        ('${FIRST_BACK}', '${FRIEND_ON_DINNER}'), ('${GHOST_BACK}', '${FRIEND_ON_DINNER}'),
        ('${SOFA_BACK}', '${FRIEND_ON_SOFA}'), ('${THEIR_BACK}', '${THEIR_SHARE}');
    `)
    .simple()
})
after(async () => {
  await empty()
  await closeDb()
})

const refused = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code
const idsOf = (shares: readonly { id: string }[]) => shares.map((share) => share.id)

test('a share is read with who owes it, on what, and what came back on it, the ghost refunds included', async () => {
  assert.deepEqual(await sharesOn(db(), OWNER, { movementIds: [DINNER], commitmentIds: [SOFA, PHONE] }), [
    {
      id: FRIEND_ON_DINNER,
      movementId: DINNER,
      commitmentId: null,
      perOccurrence: false,
      debtorActorId: FRIEND,
      amount: '30.10',
      closed: false,
      refunded: '15.25',
      lastRefundedOn: '2026-02-20',
    },
    {
      id: EMPLOYER_ON_DINNER,
      movementId: DINNER,
      commitmentId: null,
      perOccurrence: false,
      debtorActorId: EMPLOYER,
      amount: '20.00',
      closed: true,
      refunded: '0.00',
      lastRefundedOn: null,
    },
    {
      id: FRIEND_ON_SOFA,
      movementId: null,
      commitmentId: SOFA,
      perOccurrence: false,
      debtorActorId: FRIEND,
      amount: '100.00',
      closed: false,
      refunded: '60.00',
      lastRefundedOn: '2026-02-12',
    },
    {
      id: EMPLOYER_ON_PHONE,
      movementId: null,
      commitmentId: PHONE,
      perOccurrence: true,
      debtorActorId: EMPLOYER,
      amount: '10.00',
      closed: false,
      refunded: '0.00',
      lastRefundedOn: null,
    },
  ])
})

test('shares are found by the expense, by the commitment or by their own id, and none is when nothing is named', async () => {
  const found = async (named: Parameters<typeof sharesOn>[2]) => idsOf(await sharesOn(db(), OWNER, named))
  assert.deepEqual(await found({ movementIds: [TRAIN, DINNER] }), [FRIEND_ON_DINNER, EMPLOYER_ON_DINNER])
  assert.deepEqual(await found({ commitmentIds: [PHONE] }), [EMPLOYER_ON_PHONE])
  assert.deepEqual(await found({ ids: [EMPLOYER_ON_PHONE, EMPLOYER_ON_DINNER] }), [
    EMPLOYER_ON_DINNER,
    EMPLOYER_ON_PHONE,
  ])
  // Named twice, a share is given once.
  assert.deepEqual(await found({ commitmentIds: [SOFA], ids: [FRIEND_ON_SOFA] }), [FRIEND_ON_SOFA])
  for (const named of [{}, { movementIds: [] }, { movementIds: [TRAIN] }, { ids: [MISSING] }])
    assert.deepEqual(await found(named), [], JSON.stringify(named))
})

test('the shares and the plans of someone else are never given', async () => {
  const theirs = { movementIds: [THEIR_DINNER], ids: [THEIR_SHARE] }
  assert.deepEqual(idsOf(await sharesOn(db(), STRANGER, theirs)), [THEIR_SHARE])
  assert.deepEqual(await sharesOn(db(), OWNER, theirs), [])
  assert.deepEqual(await inTransaction((tx) => holdShares(tx, OWNER, theirs)), [])
  assert.deepEqual([...(await plansOf(db(), OWNER, [THEIR_SHARE])).keys()], [])
})

test('a plan is read line by line in the order it was stated, and a share without one is left out', async () => {
  const shares = [FRIEND_ON_SOFA, EMPLOYER_ON_DINNER, FRIEND_ON_DINNER]
  assert.deepEqual(
    await plansOf(db(), OWNER, shares),
    new Map([
      [
        FRIEND_ON_DINNER,
        [
          { dueOn: '2026-04-01', amount: '10.00' },
          { dueOn: '2026-03-01', amount: '20.10' },
        ],
      ],
      [FRIEND_ON_SOFA, [{ dueOn: '2026-05-01', amount: '100.00' }]],
    ]),
  )
  assert.deepEqual(await plansOf(db(), OWNER, []), new Map())
})

test('one share is read by its id, and refused alike when it is missing or someone else’s', async () => {
  const share = await inTransaction((tx) => shareOf(tx, OWNER, FRIEND_ON_DINNER))
  assert.deepEqual([share.id, share.refunded], [FRIEND_ON_DINNER, '15.25'])
  for (const unknown of [MISSING, THEIR_SHARE])
    await assert.rejects(
      inTransaction((tx) => shareOf(tx, OWNER, unknown)),
      refused('claim_not_found'),
    )
})

/** What `second` gives, started once `first` has written; `then` runs, and `first` commits, once it waits. */
async function meanwhile<T>(
  first: (tx: Executor) => Promise<unknown>,
  second: (tx: Executor) => Promise<T>,
  then: (tx: Executor) => Promise<unknown> = async () => {},
): Promise<T> {
  let started: Promise<T> | undefined
  await inTransaction(async (tx) => {
    const [{ pid }] = await tx<[{ pid: number }]>`select pg_backend_pid() as pid`
    await first(tx)
    started = inTransaction(second)
    // Awaited below: until then, a failure of the first one is the one to report.
    let ended = false
    started.then(
      () => (ended = true),
      () => (ended = true),
    )
    for (let waits = false; !waits; ) {
      assert.ok(!ended, 'the second one did not wait for the first')
      ;[{ waits } = { waits: false }] = await db()<{ waits: boolean }[]>`
        select exists (select from pg_locks where not granted and ${pid} = any(pg_blocking_pids(pid))) as waits
      `
    }
    await then(tx)
  })
  return (await started) ?? assert.fail('the second one never started')
}

const TIMEOUT = { timeout: 20_000 }

for (const [read, reading] of Object.entries({
  shareOf: (tx: Executor) => shareOf(tx, OWNER, FRIEND_ON_DINNER),
  holdShares: async (tx: Executor) => (await holdShares(tx, OWNER, { movementIds: [DINNER] }))[0]!,
}))
  test(`${read} counts the refund it waited for`, TIMEOUT, async () => {
    const share = await meanwhile(async (tx) => {
      await holdShares(tx, OWNER, { ids: [FRIEND_ON_DINNER] })
      await tx`update ledger.movement set amount = 7, source_actor_id = ${FRIEND} where id = ${SALARY}`
      await tx`insert into recoveries.refund (movement_id, share_id) values (${SALARY}, ${FRIEND_ON_DINNER})`
    }, reading)
    assert.deepEqual([share.id, share.refunded], [FRIEND_ON_DINNER, '22.25'])
  })

test('shares are held by ascending id, whatever order they are named in', TIMEOUT, async () => {
  const [low, high] = [EMPLOYER_ON_DINNER, FRIEND_ON_DINNER]
  await meanwhile(
    (tx) => holdShares(tx, OWNER, { ids: [low] }),
    async (tx) => idsOf(await holdShares(tx, OWNER, { ids: [high, low] })),
    // Were the other one holding it already, each would wait for the other.
    (tx) => holdShares(tx, OWNER, { ids: [high] }),
  )
})

const links = async (movementId: string) => {
  const [refund] = await db()`select share_id from recoveries.refund where movement_id = ${movementId}`
  const [funding] = await db()`
    select commitment_id from recoveries.reserve_funding where movement_id = ${movementId}
  `
  return { refundsShareId: refund?.shareId ?? null, reservesCommitmentId: funding?.commitmentId ?? null }
}

test('links are brought to what they are said to be: missing, different, left over, then unchanged', async () => {
  const none = { refundsShareId: null, reservesCommitmentId: null }
  for (const said of [
    { ...none, refundsShareId: FRIEND_ON_SOFA },
    { ...none, refundsShareId: FRIEND_ON_DINNER },
    { ...none, refundsShareId: FRIEND_ON_DINNER },
    { ...none, reservesCommitmentId: SOFA },
    { ...none, reservesCommitmentId: PHONE },
    { ...none, reservesCommitmentId: PHONE },
    none,
    none,
  ]) {
    await inTransaction((tx) => restoreLinks(tx, OWNER, SALARY, said))
    assert.deepEqual(await links(SALARY), said)
  }
  // The links of the other incomes are left alone.
  assert.deepEqual(await links(FIRST_BACK), { ...none, refundsShareId: FRIEND_ON_DINNER })
})

test('no link is brought to what is missing or someone else’s, and nothing is written', async () => {
  const none = { refundsShareId: null, reservesCommitmentId: null }
  for (const [code, movementId, said] of [
    ['movement_not_found', MISSING, none],
    ['movement_not_found', THEIR_BACK, none],
    ['movement_not_found', THEIR_BACK, { ...none, refundsShareId: FRIEND_ON_DINNER }],
    ['claim_not_found', FIRST_BACK, { ...none, refundsShareId: THEIR_SHARE }],
    ['claim_not_found', FIRST_BACK, { ...none, refundsShareId: MISSING }],
    ['commitment_not_found', FIRST_BACK, { ...none, reservesCommitmentId: THEIR_PHONE }],
    ['commitment_not_found', FIRST_BACK, { ...none, reservesCommitmentId: MISSING }],
  ] as const) {
    // Outside a transaction: what is written before the refusal would stay.
    await assert.rejects(restoreLinks(db(), OWNER, movementId, said), refused(code), JSON.stringify(said))
    assert.deepEqual(await links(FIRST_BACK), { ...none, refundsShareId: FRIEND_ON_DINNER })
    assert.deepEqual(await links(THEIR_BACK), { ...none, refundsShareId: THEIR_SHARE })
  }
})

test('the day of the last refund is the latest one the money moved on, whatever order they were entered in', async () => {
  await db()`update ledger.movement set happened_on = ${day('2026-02-25')} where id = ${GHOST_BACK}`
  const [share] = await sharesOn(db(), OWNER, { ids: [FRIEND_ON_DINNER] })
  assert.equal(share?.lastRefundedOn, '2026-02-25')
})
