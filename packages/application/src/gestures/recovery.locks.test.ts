import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { DomainError } from '@abacus/core/domain/errors'
import { closeDb, db, type Executor, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  confirmOccurrence,
  contextFor,
  correctBalanceCheck,
  correctMovement,
  createAccount,
  createActor,
  createSubscription,
  declareMovement,
  deleteBalanceCheck,
  deleteMovement,
  editCommitment,
  mergeActors,
  movements,
  planShare,
  Refusal,
  recordBalanceCheck,
  settleCheckGap,
} from '../index.ts'

/*
 * Who owes what of an expense and what pays it back, changed by two gestures at
 * once. Both are started while another transaction holds what they need, so that
 * they meet in a known order: the second one goes on from what the first one
 * wrote, or is refused, and neither is cancelled for the other to go on.
 */

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

let person: Context
let checking: string
let alex: string
let sam: string

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('first', 'first', 'first@test.local', true)
  `
  person = await contextFor('first')
  checking = (await createAccount(person, { name: 'Checking', behavior: 'payment' })).id
  alex = (await createActor(person, { name: 'Alex' })).id
  sam = (await createActor(person, { name: 'Sam' })).id
})
after(async () => {
  await empty()
  await closeDb()
})

type Owed = { by: string; amount: string }[]
const sharesOf = (owed: Owed) => owed.map(({ by, amount }) => ({ debtor: { id: by }, amount }))

/** A dinner of 60, and who owes what of it. */
async function dinner(owed: Owed = [], links: Links = {}) {
  const { movement } = await declareMovement(person, {
    happenedOn: '2026-03-01',
    amount: '60',
    sourceAccountId: checking,
    targetActor: { name: 'Restaurant', create: true },
    ...(owed.length > 0 && { refundShares: sharesOf(owed) }),
    ...links,
  })
  return movement.id
}

type Links = Partial<Parameters<typeof declareMovement>[1]>
const incomeOf = (from: string, amount: string, links: Links = {}) => ({
  happenedOn: '2026-03-02',
  amount,
  sourceActor: { id: from },
  targetAccountId: checking,
  ...links,
})
const received = async (from: string, amount: string, links?: Links) =>
  (await declareMovement(person, incomeOf(from, amount, links))).movement.id

const read = async (id: string) => (await movements(person, { ids: [id] })).movements[0]

/** Who owes what of an expense and what they paid back of it, by person. */
const owedOn = async (id: string) =>
  ((await read(id))?.shares ?? [])
    .map(({ debtorActorId, amount, refunded }) => [
      debtorActorId === alex ? 'Alex' : 'Sam',
      amount.amount,
      refunded.amount,
    ])
    .toSorted()

const shareOn = async (id: string) => (await read(id))?.shares[0]?.id ?? assert.fail('nobody owes anything')

/** What became of a gesture: its refusal, or that it went through. */
const outcomeOf = (gesture: Promise<unknown>): Promise<string> =>
  gesture.then(
    () => 'done',
    (error) => {
      if (error instanceof Refusal || error instanceof DomainError) return error.code
      throw error
    },
  )

/** Waits until that many connections to this database wait for a lock. */
async function waiting(wanted: number): Promise<void> {
  for (const start = Date.now(); Date.now() - start < 10_000; ) {
    const [row] = await db()<{ waits: number }[]>`
      select count(*)::int as waits from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `
    if (row!.waits >= wanted) return
  }
  assert.fail(`fewer than ${wanted} waited`)
}

/**
 * What becomes of two gestures that both need what `hold` keeps, the second one
 * started once the first one waits for it. One that never waits goes on alone.
 */
async function crossed(
  hold: (tx: Executor) => Promise<unknown>,
  first: () => Promise<unknown>,
  second: () => Promise<unknown>,
): Promise<string[]> {
  const started: Promise<string>[] = []
  await inTransaction(async (tx) => {
    await hold(tx)
    for (const gesture of [first, second]) {
      const outcome = outcomeOf(gesture())
      started.push(outcome)
      // Awaited below: until then, a failure of the hold is the one to report.
      outcome.catch(() => {})
      await Promise.race([waiting(started.length), outcome])
    }
  })
  return await Promise.all(started)
}

/** Held from what a foreign key asks of it too: what is about to point at it waits as well. */
const movementHeld = (id: string) => (tx: Executor) =>
  tx`select from ledger.movement where id = ${id} for update`
const shareHeld = (id: string) => (tx: Executor) => tx`select from advance_share where id = ${id} for update`

/* V2: what an income is tied to, when it is corrected twice at once. */

test('an income tied to an expense while its note is corrected keeps both', async () => {
  const expense = await dinner([{ by: alex, amount: '30' }])
  const income = await received(alex, '30')
  const tied = () => correctMovement(person, { id: income, refundsMovementId: expense })
  const noted = () => correctMovement(person, { id: income, note: 'thanks' })
  assert.deepEqual(await crossed(movementHeld(income), tied, noted), ['done', 'done'])
  const after = await read(income)
  assert.deepEqual([after?.refundsMovementId, after?.note], [expense, 'thanks'])
  assert.deepEqual(await owedOn(expense), [['Alex', '30.00', '30.00']])
})

const gym = async () =>
  (
    await createSubscription(person, {
      label: 'Gym',
      actor: { name: 'Club', create: true },
      accountId: checking,
      amount: '30',
      periodUnit: 'month',
      firstDueOn: '2026-03-15',
    })
  ).commitment.id

test('an income received for a commitment while its note is corrected keeps both', async () => {
  const commitment = await gym()
  const income = await received(alex, '30')
  const kept = () => correctMovement(person, { id: income, reservesCommitmentId: commitment })
  const noted = () => correctMovement(person, { id: income, note: 'for the gym' })
  assert.deepEqual(await crossed(movementHeld(income), kept, noted), ['done', 'done'])
  const after = await read(income)
  assert.deepEqual([after?.reservesCommitmentId, after?.note], [commitment, 'for the gym'])
})

test('an income tied to a share and to a commitment at once keeps the first one alone', async () => {
  const expense = await dinner([{ by: alex, amount: '30' }])
  const commitment = await gym()
  const pays = (id: string) => () => correctMovement(person, { id, refundsMovementId: expense })
  const feeds = (id: string) => () => correctMovement(person, { id, reservesCommitmentId: commitment })
  const links = async (id: string) => {
    const after = await read(id)
    return [after?.refundsMovementId, after?.reservesCommitmentId]
  }

  const one = await received(alex, '10')
  assert.deepEqual(await crossed(movementHeld(one), pays(one), feeds(one)), ['done', 'reserve_or_refund'])
  assert.deepEqual(await links(one), [expense, null])

  const other = await received(alex, '10')
  assert.deepEqual(await crossed(movementHeld(other), feeds(other), pays(other)), [
    'done',
    'reserve_or_refund',
  ])
  assert.deepEqual(await links(other), [null, commitment])
})

/* V3: a share and what comes back on it. */

const refunds = {
  declared: async (share: string) => () =>
    declareMovement(person, incomeOf(alex, '30', { refundsShareId: share })),
  corrected: async (share: string) => {
    const income = await received(alex, '30')
    return () => correctMovement(person, { id: income, refundsShareId: share })
  },
}

for (const [how, prepare] of Object.entries(refunds)) {
  test(`a share is not lowered below a refund ${how} meanwhile, nor paid back above what it became`, async () => {
    const states = []
    for (const refundFirst of [true, false]) {
      const expense = await dinner([{ by: alex, amount: '30' }])
      const share = await shareOn(expense)
      const refunded = await prepare(share)
      const lowered = () =>
        correctMovement(person, { id: expense, refundShares: sharesOf([{ by: alex, amount: '10' }]) })
      const [first, second] = refundFirst ? [refunded, lowered] : [lowered, refunded]
      states.push([await crossed(shareHeld(share), first, second), await owedOn(expense)])
    }
    assert.deepEqual(states, [
      [['done', 'advance_below_refunds'], [['Alex', '30.00', '30.00']]],
      [['done', 'refund_above_share'], [['Alex', '10.00', '0.00']]],
    ])
  })

  test(`a share is not taken off its expense under a refund ${how} meanwhile, nor paid back once it is`, async () => {
    const states = []
    for (const refundFirst of [true, false]) {
      const expense = await dinner([{ by: alex, amount: '30' }])
      const share = await shareOn(expense)
      const refunded = await prepare(share)
      const dropped = () => correctMovement(person, { id: expense, refundShares: null })
      const [first, second] = refundFirst ? [refunded, dropped] : [dropped, refunded]
      states.push([await crossed(shareHeld(share), first, second), await owedOn(expense)])
    }
    assert.deepEqual(states, [
      [['done', 'advance_has_refund'], [['Alex', '30.00', '30.00']]],
      [['done', 'claim_not_found'], []],
    ])
  })

  test(`an expense is not deleted under a refund ${how} meanwhile, nor paid back once it is`, async () => {
    const states = []
    for (const refundFirst of [true, false]) {
      const expense = await dinner([{ by: alex, amount: '30' }])
      const share = await shareOn(expense)
      const refunded = await prepare(share)
      const deleted = () => deleteMovement(person, { id: expense })
      const [first, second] = refundFirst ? [refunded, deleted] : [deleted, refunded]
      states.push([await crossed(shareHeld(share), first, second), Boolean(await read(expense))])
    }
    assert.deepEqual(states, [
      [['done', 'refunded_movement'], true],
      [['done', 'claim_not_found'], false],
    ])
  })
}

/* V4: the shares of an expense, taken together. */

const paidBack = {
  declared: async (from: string, expense: string) => () =>
    declareMovement(person, incomeOf(from, '40', { refundsMovementId: expense })),
  corrected: async (from: string, expense: string) => {
    const income = await received(from, '40')
    return () => correctMovement(person, { id: income, refundsMovementId: expense })
  },
}

for (const [how, prepare] of Object.entries(paidBack))
  test(`two people who pay back at once an expense they owed nothing of, by incomes ${how}, never owe more than it cost`, async () => {
    const expense = await dinner()
    const [first, second] = [await prepare(alex, expense), await prepare(sam, expense)]
    assert.deepEqual(await crossed(movementHeld(expense), first, second), [
      'done',
      'advance_amount_too_large',
    ])
    assert.deepEqual(await owedOn(expense), [['Alex', '40.00', '40.00']])
  })

test('an expense deleted before what pays it back is tied to it is not found', async () => {
  const expense = await dinner()
  const income = await received(alex, '40')
  const outcomes = await crossed(
    movementHeld(expense),
    () => deleteMovement(person, { id: expense }),
    () => correctMovement(person, { id: income, refundsMovementId: expense }),
  )
  assert.deepEqual(outcomes, ['done', 'movement_not_found'])
  assert.equal((await read(income))?.refundsShareId, null)
})

test('an expense lowered is held against what others came to owe of it meanwhile', async () => {
  const expense = await dinner([{ by: alex, amount: '40' }])
  const outcomes = await crossed(
    movementHeld(expense),
    () =>
      correctMovement(person, {
        id: expense,
        amount: '100',
        refundShares: sharesOf([{ by: alex, amount: '80' }]),
      }),
    () => correctMovement(person, { id: expense, amount: '60' }),
  )
  assert.deepEqual(outcomes, ['done', 'advance_amount_too_large'])
  assert.deepEqual(await owedOn(expense), [['Alex', '80.00', '0.00']])
})

/* V5: a share and the plan it is paid back on. */

test('a plan always adds up to its share, whichever of the two is changed first', async () => {
  const states = []
  for (const planFirst of [true, false]) {
    const expense = await dinner([{ by: alex, amount: '30' }])
    const share = await shareOn(expense)
    const planned = () => planShare(person, { id: share, count: 2, firstDueOn: '2026-04-01' })
    const lowered = () =>
      correctMovement(person, { id: expense, refundShares: sharesOf([{ by: alex, amount: '10' }]) })
    const [first, second] = planFirst ? [planned, lowered] : [lowered, planned]
    const outcomes = await crossed(shareHeld(share), first, second)
    const plan = await db()<{ amount: string }[]>`
      select amount from advance_share_installment where share_id = ${share} order by position
    `
    states.push([outcomes, await owedOn(expense), plan.map(({ amount }) => amount)])
  }
  assert.deepEqual(states, [
    [['done', 'share_has_schedule'], [['Alex', '30.00', '0.00']], ['15.00', '15.00']],
    [['done', 'done'], [['Alex', '10.00', '0.00']], ['5.00', '5.00']],
  ])
})

/* The order the locks are taken in. */

test('an expense and the income that pays it back, tied from both sides at once, twenty times in a row', async () => {
  const expense = await dinner([{ by: alex, amount: '30' }])
  const income = await received(alex, '30')
  for (let round = 1; round <= 20; round++) {
    await Promise.all([
      correctMovement(person, { id: expense, refundedBy: [income], note: `dinner ${round}` }),
      correctMovement(person, { id: income, refundsMovementId: expense, note: `thanks ${round}` }),
    ])
    assert.deepEqual(await owedOn(expense), [['Alex', '30.00', '30.00']])
    assert.deepEqual(
      [(await read(expense))?.note, (await read(income))?.note],
      [`dinner ${round}`, `thanks ${round}`],
    )
    await correctMovement(person, { id: income, refundsMovementId: null })
  }
})

test('two expenses declared at once with the same incomes, named in opposite orders, both go through', async () => {
  const incomes = [await received(alex, '10'), await received(sam, '10')]
  // The restaurant is known before: only the incomes are left to wait for.
  await dinner()
  const spent = (refundedBy: string[]) => () => dinner([], { refundedBy })
  const held = async (tx: Executor) => {
    for (const id of incomes) await movementHeld(id)(tx)
  }
  assert.deepEqual(await crossed(held, spent(incomes), spent(incomes.toReversed())), ['done', 'done'])
})

test('a merge takes the commitments before the shares, as every gesture does', async () => {
  const club = (await createActor(person, { name: 'Club' })).id
  const commitment = await gym()
  const share = await shareOn(await dinner([{ by: club, amount: '30' }]))
  let merge: Promise<unknown> | undefined
  await inTransaction(async (tx) => {
    await tx`select from commitments.commitment where id = ${commitment} for update`
    merge = mergeActors(person, { keepId: alex, absorbedId: club })
    merge.catch(() => {})
    await waiting(1)
    await tx`select from advance_share where id = ${share} for update nowait`
  })
  await merge
})

test('two people merged while a refund of one of them is corrected both go through', async () => {
  for (const mergeFirst of [true, false]) {
    const twin = (await createActor(person, { name: 'Alexandre' })).id
    const expense = await dinner([{ by: twin, amount: '30' }])
    const share = await shareOn(expense)
    const income = await received(twin, '30', { refundsShareId: share })
    const merged = () => mergeActors(person, { keepId: alex, absorbedId: twin })
    const lowered = () => correctMovement(person, { id: income, amount: '20' })
    const [first, second] = mergeFirst ? [merged, lowered] : [lowered, merged]
    assert.deepEqual(await crossed(shareHeld(share), first, second), ['done', 'done'])
    assert.equal((await read(income))?.sourceActorId, alex)
    assert.deepEqual(await owedOn(expense), [['Alex', '30.00', '20.00']])
    // The name is free again for the next round.
    await db()`delete from ledger.actor_alias where actor_id = ${alex}`
  }
})

test('a balance check deleted while its correction drops what settled it goes through', async () => {
  for (const deletedFirst of [true, false]) {
    const check = await recordBalanceCheck(person, {
      accountId: checking,
      checkedOn: '2026-03-10',
      declaredBalance: '-500',
    })
    const { movement } = await settleCheckGap(person, { checkId: check.id, actor: { id: sam } })
    await correctMovement(person, { id: movement.id, refundShares: sharesOf([{ by: alex, amount: '30' }]) })
    const deleted = () => deleteBalanceCheck(person, { id: check.id })
    const squared = () =>
      correctBalanceCheck(person, { id: check.id, declaredBalance: check.computedBalance.amount })
    const [first, second] = deletedFirst ? [deleted, squared] : [squared, deleted]
    const outcomes = await crossed(shareHeld(await shareOn(movement.id)), first, second)
    assert.deepEqual(outcomes, ['done', deletedFirst ? 'check_not_found' : 'done'])
    assert.equal(await read(movement.id), undefined)
  }
})

/** An account of its own checked at -500, and the adjustment that settled the gap, of which Alex owes 30. */
async function settledCheck(name: string) {
  const { id: accountId } = await createAccount(person, { name, behavior: 'payment' })
  const said = { accountId, checkedOn: '2026-03-10', declaredBalance: '-500' }
  const { id: check } = await recordBalanceCheck(person, said)
  const { movement } = await settleCheckGap(person, { checkId: check, actor: { id: sam } })
  await correctMovement(person, { id: movement.id, refundShares: sharesOf([{ by: alex, amount: '30' }]) })
  return { check, adjustment: movement.id, share: await shareOn(movement.id) }
}

/** Both take the adjustment of a check away. */
const takenAway = {
  deleted: (id: string) => deleteBalanceCheck(person, { id }),
  squared: (id: string) => correctBalanceCheck(person, { id, declaredBalance: '0' }),
}

for (const [how, takeAway] of Object.entries(takenAway)) {
  test(`a check ${how} is held before its adjustment, and that one before its shares`, async () => {
    const { check, adjustment, share } = await settledCheck('Savings')
    let gone: Promise<unknown> | undefined
    await inTransaction(async (tx) => {
      await movementHeld(adjustment)(tx)
      gone = takeAway(check)
      gone.catch(() => {})
      await waiting(1)
      const free = [
        await tx`select id from ledger.balance_check where id = ${check} for update skip locked`,
        await tx`select id from recoveries.advance_share where id = ${share} for update skip locked`,
      ]
      assert.deepEqual(
        free.map((rows) => rows.length),
        [0, 1],
      )
    })
    await gone
    assert.equal(await read(adjustment), undefined)
  })

  test(`a check ${how} while its adjustment is paid back goes through, or is refused in words`, async () => {
    for (const goneFirst of [true, false])
      for (const by of ['refundsMovementId', 'refundsShareId']) {
        const { check, adjustment, share } = await settledCheck(`Savings ${goneFirst} ${by}`)
        const named = by === 'refundsShareId' ? share : adjustment
        const gone = () => takeAway(check)
        const paidBack = () => received(alex, '30', { [by]: named })
        const [first, second] = goneFirst ? [gone, paidBack] : [paidBack, gone]
        const notFound = by === 'refundsShareId' ? 'claim_not_found' : 'movement_not_found'
        assert.deepEqual(await crossed(shareHeld(share), first, second), [
          'done',
          goneFirst ? notFound : 'refunded_movement',
        ])
        assert.equal(Boolean(await read(adjustment)), !goneFirst)
      }
  })
}

/* The commitment an income is received for is held before any movement, with those the movements paid. */

/** A gym whose first occurrence is paid, and an income of Alex, received for it or not. */
async function paidGym({ reserved = false } = {}) {
  const commitment = await gym()
  const { movement } = await confirmOccurrence(person, { id: commitment })
  const income = await received(alex, '10', reserved ? { reservesCommitmentId: commitment } : {})
  return { commitment, expense: movement.id, income }
}

test('an income taken for a commitment while it pays back an occurrence of it is tied to the first one alone', async () => {
  for (const reserveFirst of [true, false])
    for (const from of ['income', 'expense']) {
      const { commitment, expense, income } = await paidGym()
      const kept = () => correctMovement(person, { id: income, reservesCommitmentId: commitment })
      const paidBack = () =>
        correctMovement(
          person,
          from === 'income'
            ? { id: income, refundsMovementId: expense }
            : { id: expense, refundedBy: [income] },
        )
      const [first, second] = reserveFirst ? [kept, paidBack] : [paidBack, kept]
      assert.deepEqual(await crossed(movementHeld(income), first, second), ['done', 'reserve_or_refund'])
      const after = await read(income)
      assert.deepEqual(
        [after?.reservesCommitmentId, after?.refundsMovementId],
        reserveFirst ? [commitment, null] : [null, expense],
      )
    }
})

test('an income received for a commitment has its note corrected while it goes to an occurrence of it', async () => {
  for (const notedFirst of [true, false]) {
    const { expense, income } = await paidGym({ reserved: true })
    const noted = () => correctMovement(person, { id: income, note: 'thanks' })
    const moved = () =>
      correctMovement(person, { id: income, reservesCommitmentId: null, refundsMovementId: expense })
    const [first, second] = notedFirst ? [noted, moved] : [moved, noted]
    assert.deepEqual(await crossed(movementHeld(income), first, second), ['done', 'done'])
    const after = await read(income)
    assert.deepEqual([after?.refundsMovementId, after?.note], [expense, 'thanks'])
  }
})

test('an income declared for a commitment goes through while the commitment goes to the same new person', async () => {
  const commitment = await gym()
  const nina = { name: 'Nina', create: true }
  const outcomes = await crossed(
    (tx) => tx`select from ledger.account where id = ${checking} for update`,
    () =>
      declareMovement(person, {
        ...incomeOf(alex, '10', { reservesCommitmentId: commitment }),
        sourceActor: nina,
      }),
    () => editCommitment(person, { id: commitment, actor: nina }),
  )
  assert.deepEqual(outcomes, ['done', 'done'])
})

for (const [how, takeAway] of Object.entries(takenAway))
  test(`a check ${how} while its adjustment is corrected lets both go through`, async () => {
    for (const correctedFirst of [true, false]) {
      const { check, adjustment } = await settledCheck(`Savings ${correctedFirst}`)
      const corrected = () => correctMovement(person, { id: adjustment, note: 'Coins' })
      const gone = () => takeAway(check)
      const [first, second] = correctedFirst ? [corrected, gone] : [gone, corrected]
      assert.deepEqual(await crossed(movementHeld(adjustment), first, second), [
        'done',
        correctedFirst ? 'done' : 'movement_not_found',
      ])
      assert.equal(await read(adjustment), undefined)
    }
  })
