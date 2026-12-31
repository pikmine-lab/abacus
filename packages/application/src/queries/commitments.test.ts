import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { createActivity } from '@abacus/core/services/catalog'
import { declareAsset } from '@abacus/core/services/investments'
import { refundShare } from '@abacus/core/services/movements'
import { type CalendarDate, closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  cancelCommitment,
  changeCommitmentAccount,
  commitments,
  confirmOccurrence,
  contextFor,
  createAccount,
  createActor,
  createCard,
  createCategory,
  createFinancing,
  createInvestmentPlan,
  createSubscription,
  declareMovement,
  financingSchedule,
  judgeSubscription,
  Refusal,
  type RefusalCode,
  setTimeZone,
} from '../index.ts'
import { assertSameQueryCount } from '../query-count.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

const day = (text: string) => text as CalendarDate

let me: Context
let other: Context

beforeEach(async () => {
  await empty()
  await db()`delete from market.instrument`
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  // The day every occurrence below is told from.
  me = { ...(await contextFor('first')), today: day('2026-03-15') }
  other = { ...(await contextFor('second')), today: day('2026-03-15') }
})
after(async () => {
  await empty()
  await db()`delete from market.instrument`
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code
const eur = (amount: string) => ({ amount, currency: 'EUR' })
const usd = (amount: string) => ({ amount, currency: 'USD' })
const labels = (lines: readonly { label: string }[]) => lines.map(({ label }) => label)

/** What the tests keep of a commitment they declare. */
const idOf = async (declared: Promise<{ commitment: { id: string } }>) => ({
  id: (await declared).commitment.id,
})

/** What the commitments below are paid from, and to. */
async function ledger(person = me) {
  const checking = await createAccount(person, { name: 'Checking', behavior: 'payment' })
  const joint = await createAccount(person, { name: 'Joint', behavior: 'payment' })
  const broker = await createAccount(person, { name: 'Broker', behavior: 'investment' })
  const card = await createCard(person, {
    name: 'Visa',
    accountId: checking.id,
    expiryMonth: '2099-01',
    debitMode: 'immediate',
  })
  const shop = await createActor(person, { name: 'Shop' })
  const friend = await createActor(person, { name: 'Friend' })
  const subscription = (
    label: string,
    amount: number,
    more: Partial<Parameters<typeof createSubscription>[1]> = {},
  ) =>
    idOf(
      createSubscription(person, {
        label,
        amount: String(amount),
        actor: { id: shop.id },
        accountId: checking.id,
        periodUnit: 'month',
        firstDueOn: '2026-04-01',
        ...more,
      }),
    )
  const financing = (
    label: string,
    amounts: number[],
    more: Partial<Parameters<typeof createFinancing>[1]> = {},
  ) =>
    idOf(
      createFinancing(person, {
        label,
        actor: { id: shop.id },
        accountId: checking.id,
        installmentsTotal: amounts.length,
        installments: amounts.map((amount, index) => ({
          dueOn: `2026-0${index + 3}-10`,
          amount: String(amount),
        })),
        firstDueOn: '2026-03-10',
        ...more,
      }),
    )
  const plan = async (label: string, amount: number, firstDueOn = '2026-04-05') => {
    const asset = await declareAsset(person.userId, { name: `Fund of ${label}`, nature: 'fund' })
    const declared = await idOf(
      createInvestmentPlan(person, {
        label,
        amount: String(amount),
        accountId: checking.id,
        targetAccountId: broker.id,
        asset: { id: asset.id },
        periodUnit: 'month',
        firstDueOn,
      }),
    )
    return { ...declared, assetId: asset.id }
  }
  return { checking, joint, broker, card, shop, friend, subscription, financing, plan }
}

const listed = async (label: string, input: Parameters<typeof commitments>[1] = {}, person = me) =>
  (await commitments(person, { activeOnly: false, ...input })).commitments.find((c) => c.label === label) ??
  assert.fail(`${label} is not listed`)

test('a commitment says all that was declared of it, and the next account it moves to', async () => {
  const { checking, joint, card, shop, subscription } = await ledger()
  const category = await createCategory(me, { name: 'Leisure' })
  const activity = await createActivity(me.userId, { name: 'Freelance', kind: 'personal' })
  const { id } = await subscription('Music', 30, {
    periodCount: 3,
    categoryId: category.id,
    activityId: activity.id,
    cardId: card.id,
    judgment: 'reducible',
    judgmentNote: 'family plan',
    engagedUntil: '2026-12-31',
  })
  await changeCommitmentAccount(me, { id: id, accountId: joint.id, effectiveOn: '2026-06-01' })

  assert.deepEqual((await commitments(me, {})).commitments, [
    {
      id,
      kind: 'subscription',
      direction: 'outgoing',
      label: 'Music',
      actorId: shop.id,
      accountId: checking.id,
      nextAccountMove: { accountId: joint.id, effectiveOn: '2026-06-01' },
      cardId: card.id,
      categoryId: category.id,
      activityId: activity.id,
      targetAccountId: null,
      assetId: null,
      amount: eur('30.00'),
      amountEur: eur('30.00'),
      monthlyEur: eur('10.00'),
      periodUnit: 'month',
      periodCount: 3,
      nextDueOn: '2026-04-01',
      judgment: 'reducible',
      judgmentNote: 'family plan',
      engagedUntil: '2026-12-31',
      cancelledOn: null,
      settledOn: null,
      installmentsTotal: null,
      totalAmount: null,
      progress: null,
      shares: [],
      monthlyExpectedBack: null,
      reserve: null,
      coverage: null,
    },
  ])
  // Read from the day of the move, the account is the new one.
  const moved = await listed('Music', {}, { ...me, today: day('2026-06-01') })
  assert.deepEqual([moved.accountId, moved.nextAccountMove], [joint.id, null])
})

test('a commitment in another currency is converted at a rate read first, with what is expected back of it', async () => {
  const today = await contextFor(me.userId)
  const { friend, subscription } = await ledger()
  await subscription('Cloud', 100, {
    currency: 'USD',
    periodCount: 2,
    refundShares: [{ debtor: { id: friend.id }, amount: '50' }],
  })
  // As if nothing had been read when it was declared.
  await db()`delete from market.instrument`

  const { commitments: read, totals } = await commitments(today, {})
  const [cloud] = read
  assert.deepEqual(
    [cloud?.amount, cloud?.amountEur, cloud?.monthlyEur, cloud?.monthlyExpectedBack],
    [usd('100.00'), eur('86.00'), eur('43.00'), eur('21.50')],
  )
  assert.deepEqual(
    cloud?.shares.map(({ id: _, ...share }) => share),
    [
      {
        debtorActorId: friend.id,
        perOccurrence: true,
        amount: usd('50.00'),
        refunded: usd('0.00'),
        lastRefundedOn: null,
      },
    ],
  )
  assert.deepEqual([totals.monthlyCost, totals.expectedBack], [eur('43.00'), eur('21.50')])
})

test('a rate is asked for the commitments read, and for no other', async () => {
  const today = await contextFor(me.userId)
  const { card, subscription } = await ledger()
  const { id } = await subscription('Cloud', 100, { currency: 'USD' })
  await cancelCommitment(today, { id })
  await subscription('Radio', 100, { currency: 'GBP' })
  await db()`delete from market.instrument`
  const asked = async () =>
    (await db()<{ ref: string }[]>`select price_source_ref as ref from market.instrument order by 1`).map(
      ({ ref }) => ref,
    )

  await commitments(today, { cardId: card.id })
  assert.deepEqual(await asked(), [])
  await commitments(today, {})
  assert.deepEqual(await asked(), ['GBPEUR=X'])
  await commitments(today, { activeOnly: false })
  assert.deepEqual(await asked(), ['GBPEUR=X', 'USDEUR=X'])
})

test('a currency without any rate leaves its euros empty, adds nothing and is listed last', async () => {
  const { friend, subscription, financing } = await ledger()
  await subscription('Small', 1)
  const { id } = await subscription('Unpriced', 100, {
    refundShares: [{ debtor: { id: friend.id }, amount: '50' }],
  })
  const { id: loan } = await financing('Unpriced loan', [70, 80])
  await db()`update commitments.commitment set currency = 'XTS' where id in ${db()([id, loan])}`

  const { commitments: read, accounts, totals } = await commitments(me, {})
  assert.deepEqual(
    read.map(({ label, amount, amountEur, monthlyEur, monthlyExpectedBack, progress }) => ({
      ...{ label, amount, amountEur, monthlyEur, monthlyExpectedBack },
      remainingDue: progress?.remainingDue ?? null,
    })),
    [
      {
        label: 'Small',
        amount: eur('1.00'),
        amountEur: eur('1.00'),
        monthlyEur: eur('1.00'),
        monthlyExpectedBack: null,
        remainingDue: null,
      },
      {
        label: 'Unpriced',
        amount: { amount: '100.00', currency: 'XTS' },
        amountEur: null,
        monthlyEur: null,
        monthlyExpectedBack: null,
        remainingDue: null,
      },
      {
        label: 'Unpriced loan',
        amount: { amount: '70.00', currency: 'XTS' },
        amountEur: null,
        monthlyEur: null,
        monthlyExpectedBack: null,
        remainingDue: { amount: '150.00', currency: 'XTS' },
      },
    ],
  )
  assert.deepEqual(
    [totals.monthlyCost, totals.remainingDue, totals.expectedBack, accounts[0]?.monthly],
    [eur('1.00'), eur('0.00'), eur('0.00'), eur('1.00')],
  )
})

test('a financing says how far it has gone, what covers it, and what its reserve holds', async () => {
  const { checking, friend, financing } = await ledger()
  const { id } = await financing('Sofa', [100, 100, 200], {
    refundShares: [{ debtor: { id: friend.id }, amount: '200', perOccurrence: false }],
  })
  await confirmOccurrence(me, { id })
  const [share] = (await listed('Sofa')).shares
  await refundShare(me.userId, share?.id ?? assert.fail('nobody owes'), { amount: 80, on: '2026-03-12' })
  await declareMovement(me, {
    happenedOn: '2026-03-01',
    amount: '60',
    sourceActor: { id: friend.id },
    targetAccountId: checking.id,
    reservesCommitmentId: id,
  })

  const sofa = await listed('Sofa')
  assert.deepEqual([sofa.amount, sofa.nextDueOn], [eur('100.00'), '2026-04-10'])
  assert.deepEqual([sofa.installmentsTotal, sofa.totalAmount], [3, eur('400.00')])
  assert.deepEqual(sofa.progress, { paid: 1, paidAmount: eur('100.00'), remainingDue: eur('300.00') })
  assert.deepEqual(sofa.shares, [
    {
      id: share?.id,
      debtorActorId: friend.id,
      perOccurrence: false,
      amount: eur('200.00'),
      refunded: eur('80.00'),
      lastRefundedOn: '2026-03-12',
    },
  ])
  // Half of the total is claimed, so half of the 100 paid; the reserve pays the other half.
  assert.deepEqual(sofa.reserve, {
    received: eur('60.00'),
    drawn: eur('50.00'),
    remaining: eur('10.00'),
    releasedOn: null,
  })
  assert.deepEqual(sofa.coverage, {
    covered: eur('100.00'),
    ahead: eur('40.00'),
    refunds: { covered: eur('50.00'), ahead: eur('30.00') },
  })
  assert.equal(sofa.monthlyExpectedBack, null)
})

test('a reserve covers a financing nobody owes anything of', async () => {
  const { checking, friend, financing } = await ledger()
  const { id } = await financing('Sofa', [100, 100])
  await declareMovement(me, {
    ...{ happenedOn: '2026-03-01', amount: '60', sourceActor: { id: friend.id } },
    ...{ targetAccountId: checking.id, reservesCommitmentId: id },
  })
  const { reserve, coverage } = await listed('Sofa')
  assert.deepEqual(reserve, {
    ...{ received: eur('60.00'), drawn: eur('0.00'), remaining: eur('60.00') },
    releasedOn: null,
  })
  assert.deepEqual(coverage, { covered: eur('0.00'), ahead: eur('60.00'), refunds: null })
  // The money is for that one only.
  await financing('Oven', [50, 50])
  const oven = await listed('Oven')
  assert.deepEqual([oven.reserve, oven.coverage], [null, null])
})

test('what is owed, received or expected back of a commitment is that of its owner', async () => {
  const mine = await ledger()
  const theirs = await ledger(other)
  for (const [person, { friend, subscription }, amount] of [
    [me, mine, '5'],
    [other, theirs, '8'],
  ] as const) {
    const { id } = await subscription('Music', 20, { refundShares: [{ debtor: { id: friend.id }, amount }] })
    await declareMovement(person, {
      ...{ happenedOn: '2026-03-01', amount: `${amount}0`, sourceActor: { id: friend.id } },
      ...{ targetAccountId: (person === me ? mine : theirs).checking.id, reservesCommitmentId: id },
    })
  }
  for (const [person, amount] of [
    [me, '5'],
    [other, '8'],
  ] as const) {
    const { shares, reserve, monthlyExpectedBack } = await listed('Music', {}, person)
    assert.deepEqual(
      shares.map((share) => share.amount),
      [eur(`${amount}.00`)],
    )
    assert.deepEqual([reserve?.received, monthlyExpectedBack], [eur(`${amount}0.00`), eur(`${amount}.00`)])
    assert.deepEqual((await commitments(person, {})).totals.expectedBack, eur(`${amount}.00`))
  }
})

test('what has ended is listed only when asked for, and counts in no account, no total and no occurrence', async () => {
  const { friend, subscription, financing } = await ledger()
  await subscription('Running', 10)
  const gone = await subscription('Gone', 20, { refundShares: [{ debtor: { id: friend.id }, amount: '5' }] })
  await cancelCommitment(me, { id: gone.id, effectiveOn: '2026-03-01' })
  const paid = await financing('Paid', [40])
  await confirmOccurrence(me, { id: paid.id })

  const active = await commitments(me, {})
  const { commitments: all, ...figures } = await commitments(me, { activeOnly: false })
  assert.deepEqual(labels(active.commitments), ['Running'])
  assert.deepEqual(
    all.map((c) => [c.label, c.cancelledOn, c.settledOn]),
    [
      ['Paid', null, '2026-03-10'],
      ['Gone', '2026-03-01', null],
      ['Running', null, null],
    ],
  )
  const { commitments: _, ...ofTheActive } = active
  assert.deepEqual(figures, ofTheActive)
  assert.deepEqual([figures.totals.monthlyCost, figures.totals.expectedBack], [eur('10.00'), eur('0.00')])
})

test('an account says what it covers a month by kind, whatever pays it, then by what pays it', async () => {
  const { checking, joint, card, subscription, financing, plan } = await ledger()
  await subscription('Rent', 500, { accountId: joint.id })
  await subscription('Music', 10, { cardId: card.id })
  await subscription('Water', 20)
  await subscription('Press', 30, { cardId: card.id })
  await financing('Sofa', [100, 100], { cardId: card.id })
  await financing('Oven', [40, 40], { firstDueOn: '2026-03-10' })
  await subscription('Salary', 2000, { direction: 'incoming' })
  await plan('Savings', 300)

  const { accounts } = await commitments(me, {})
  const kind = ({ monthly, lines }: (typeof accounts)[number]['subscriptions']) => [
    monthly.amount,
    labels(lines),
  ]
  assert.deepEqual(
    accounts.map((account) => ({
      account: account.accountId,
      direction: account.direction,
      monthly: account.monthly,
      subscriptions: kind(account.subscriptions),
      financings: kind(account.financings),
      means: account.means.map((paid) => [
        ...[paid.cardId, paid.monthly.amount],
        ...[kind(paid.subscriptions), kind(paid.financings)],
      ]),
    })),
    [
      {
        account: joint.id,
        direction: 'outgoing',
        monthly: eur('500.00'),
        subscriptions: ['500.00', ['Rent']],
        financings: ['0.00', []],
        means: [[null, '500.00', ['500.00', ['Rent']], ['0.00', []]]],
      },
      {
        account: checking.id,
        direction: 'outgoing',
        monthly: eur('200.00'),
        subscriptions: ['60.00', ['Press', 'Water', 'Music']],
        financings: ['140.00', ['Oven', 'Sofa']],
        means: [
          [card.id, '140.00', ['40.00', ['Press', 'Music']], ['100.00', ['Sofa']]],
          [null, '60.00', ['20.00', ['Water']], ['40.00', ['Oven']]],
        ],
      },
      {
        account: checking.id,
        direction: 'incoming',
        monthly: eur('2000.00'),
        subscriptions: ['2000.00', ['Salary']],
        financings: ['0.00', []],
        means: [[null, '2000.00', ['2000.00', ['Salary']], ['0.00', []]]],
      },
    ],
  )
  // A line says what pays it, in whichever list it stands.
  assert.deepEqual(
    accounts[1]?.subscriptions.lines.map((c) => c.cardId),
    [card.id, null, card.id],
  )
})

test('the list and each kind inside the accounts have an order of their own', async () => {
  const { subscription, financing } = await ledger()
  await subscription('Alpha', 10, { firstDueOn: '2026-04-03' })
  await subscription('Beta', 30, { firstDueOn: '2026-04-02' })
  await financing('Car', [50, 50])
  await financing('Bike', [20, 20, 20, 20])
  const orders = async (input: Parameters<typeof commitments>[1]) => {
    const { commitments: read, accounts } = await commitments(me, input)
    return [
      labels(read),
      labels(accounts[0]?.subscriptions.lines ?? []),
      labels(accounts[0]?.financings.lines ?? []),
    ]
  }

  assert.deepEqual(await orders({}), [
    ['Car', 'Beta', 'Bike', 'Alpha'],
    ['Beta', 'Alpha'],
    ['Bike', 'Car'],
  ])
  assert.deepEqual(await orders({ sort: { field: 'next', direction: 'asc' } }), [
    ['Bike', 'Car', 'Beta', 'Alpha'],
    ['Beta', 'Alpha'],
    ['Bike', 'Car'],
  ])
  assert.deepEqual(
    await orders({
      order: {
        subscriptions: { field: 'label', direction: 'asc' },
        financings: { field: 'remaining', direction: 'desc' },
      },
    }),
    [
      ['Car', 'Beta', 'Bike', 'Alpha'],
      ['Alpha', 'Beta'],
      ['Car', 'Bike'],
    ],
  )
})

test('the totals keep cost, saving and income apart', async () => {
  const { friend, subscription, financing, plan } = await ledger()
  const kept = await subscription('Rent', 500)
  await judgeSubscription(me, { id: kept.id, judgment: 'essential' })
  await subscription('Press', 30, { judgment: 'reducible' })
  await subscription('Games', 120, {
    periodUnit: 'year',
    judgment: 'to_cancel',
    refundShares: [{ debtor: { id: friend.id }, amount: '60' }],
  })
  await financing('Sofa', [100, 100])
  await subscription('Salary', 2000, { direction: 'incoming' })
  await plan('Savings', 300)

  assert.deepEqual((await commitments(me, {})).totals, {
    monthlyCost: eur('640.00'),
    yearlyCost: eur('7680.00'),
    subscriptions: eur('540.00'),
    financings: eur('100.00'),
    remainingDue: eur('200.00'),
    savable: eur('40.00'),
    expectedBack: eur('5.00'),
    monthlyIncome: eur('2000.00'),
    yearlyIncome: eur('24000.00'),
    monthlyInvested: eur('300.00'),
    yearlyInvested: eur('3600.00'),
  })
})

test('the occurrences to decide on say what confirming them needs', async () => {
  const { checking, joint, broker, subscription, financing, plan } = await ledger()
  const rent = await subscription('Rent', 500, { firstDueOn: '2026-03-05' })
  await changeCommitmentAccount(me, { id: rent.id, accountId: joint.id, effectiveOn: '2026-04-01' })
  const sofa = await financing('Sofa', [100, 150])
  const savings = await plan('Savings', 300, '2026-03-20')
  const schedule = (await financingSchedule(me, { id: sofa.id })).installments

  const rentDue = { commitmentId: rent.id, installmentId: null, label: 'Rent', placement: null }
  const savingsDue = {
    commitmentId: savings.id,
    installmentId: null,
    label: 'Savings',
    placement: { targetAccountId: broker.id, assetId: savings.assetId },
  }
  const each = { direction: 'outgoing', periodUnit: 'month' }
  const { pending } = await commitments(me, {})
  assert.deepEqual(pending, [
    { ...rentDue, ...each, dueOn: '2026-03-05', amount: eur('500.00'), accountId: checking.id, ahead: false },
    {
      ...{ commitmentId: sofa.id, installmentId: schedule[0]?.id, label: 'Sofa', placement: null, ...each },
      ...{ dueOn: '2026-03-10', amount: eur('100.00'), accountId: checking.id, ahead: false },
    },
    {
      ...savingsDue,
      ...each,
      dueOn: '2026-03-20',
      amount: eur('300.00'),
      accountId: checking.id,
      ahead: true,
    },
    { ...rentDue, ...each, dueOn: '2026-04-05', amount: eur('500.00'), accountId: joint.id, ahead: true },
    {
      ...savingsDue,
      ...each,
      dueOn: '2026-04-20',
      amount: eur('300.00'),
      accountId: checking.id,
      ahead: true,
    },
  ])

  // As of a later day, what falls until then is due, and the next installment is there.
  const later = await commitments(me, { until: '2026-04-10' })
  assert.deepEqual(
    later.pending.filter((p) => !p.ahead).map((p) => [p.label, p.dueOn]),
    [
      ['Rent', '2026-03-05'],
      ['Sofa', '2026-03-10'],
      ['Savings', '2026-03-20'],
      ['Rent', '2026-04-05'],
      ['Sofa', '2026-04-10'],
    ],
  )
})

test('occurrences are listed a year ahead at most', async () => {
  const { subscription } = await ledger()
  await subscription('Rent', 500)
  assert.equal((await commitments(me, { until: '2027-03-15' })).pending.at(-1)?.dueOn, '2027-04-01')
  await assert.rejects(commitments(me, { until: '2027-03-16' }), refusal('invalid_input'))
})

test('an occurrence is due on the day of the person', async (t) => {
  // Already November 1st in Auckland, still October 31st in New York.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-31T23:30:00Z') })
  const { subscription } = await ledger()
  await subscription('Music', 10, { firstDueOn: '2026-11-01' })
  const firstFrom = async (timeZone: string) => {
    await setTimeZone(me, { timeZone })
    const [occurrence] = (await commitments(await contextFor(me.userId), {})).pending
    return [occurrence?.dueOn, occurrence?.ahead]
  }

  assert.deepEqual(await firstFrom('Pacific/Auckland'), ['2026-11-01', false])
  assert.deepEqual(await firstFrom('America/New_York'), ['2026-11-01', true])
})

test('a card keeps what it is billed, and that of someone else keeps nothing', async () => {
  const { card, subscription } = await ledger()
  await subscription('Rent', 500, { firstDueOn: '2026-03-01' })
  await subscription('Music', 10, { cardId: card.id, firstDueOn: '2026-03-02' })

  const billed = await commitments(me, { cardId: card.id })
  assert.deepEqual(labels(billed.commitments), ['Music'])
  assert.deepEqual([billed.accounts.length, billed.totals.monthlyCost], [1, eur('10.00')])
  assert.deepEqual([...new Set(labels(billed.pending))], ['Music'])

  const { commitments: read, accounts, pending } = await commitments(other, { cardId: card.id })
  assert.deepEqual([read, accounts, pending], [[], [], []])
})

test('the schedule of a financing reads in the order of the contract, in its currency', async () => {
  const { financing, subscription } = await ledger()
  const { id } = await financing('Sofa', [100, 150], {
    installments: [
      { dueOn: '2026-04-10', amount: '100' },
      { dueOn: '2026-03-10', amount: '150' },
    ],
    currency: 'USD',
  })
  const { installments } = await financingSchedule(me, { id })
  assert.deepEqual(
    installments.map(({ id: _, ...line }) => line),
    [
      { position: 1, dueOn: '2026-04-10', amount: usd('100.00'), movementId: null },
      { position: 2, dueOn: '2026-03-10', amount: usd('150.00'), movementId: null },
    ],
  )
  const { movement } = await confirmOccurrence(me, { id })
  const paid = (await financingSchedule(me, { id })).installments.filter((line) => line.movementId)
  assert.deepEqual(
    paid.map((line) => line.movementId),
    [movement.id],
  )

  assert.deepEqual(await financingSchedule(me, { id: (await subscription('Music', 10)).id }), {
    installments: [],
  })
  await assert.rejects(financingSchedule(other, { id }), refusal('commitment_not_found'))
})

/** Subscriptions, financings with a claim and a reserve, and plans: every read the list makes has rows to find. */
async function addCommitments(from: number, to: number, currencyOf = "'EUR'"): Promise<void> {
  await db().unsafe(
    `
    with numbers as (select n from generate_series($1::int, $2::int) n),
    checking as (select id from ledger.account where user_id = 'first' and name = 'Checking'),
    broker as (select id from ledger.account where user_id = 'first' and name = 'Broker'),
    shop as (select id from ledger.actor where user_id = 'first' and name = 'Shop'),
    friend as (select id from ledger.actor where user_id = 'first' and name = 'Friend'),
    assets as (
      insert into asset (user_id, name, nature) select 'first', 'Fund ' || n, 'fund' from numbers returning id, name
    ),
    declared as (
      insert into commitments.commitment (user_id, kind, label, actor_id, account_id, amount, currency, period_unit,
                                          next_due_on, installments_total, total_amount, target_account_id,
                                          target_account_behavior, asset_id)
      select 'first', d.kind, d.kind || ' ' || n, case when d.kind <> 'investment_plan' then shop.id end, checking.id,
             30, case when d.kind = 'subscription' then ${currencyOf} else 'EUR' end, 'month', '2026-03-01',
             case when d.kind = 'financing' then 1 end, case when d.kind = 'financing' then 30 end,
             case when d.kind = 'investment_plan' then broker.id end,
             case when d.kind = 'investment_plan' then 'investment' end,
             case when d.kind = 'investment_plan' then assets.id end
      from numbers join assets on assets.name = 'Fund ' || n, checking, broker, shop,
           (values ('subscription'), ('financing'), ('investment_plan')) d (kind)
      returning id, kind
    ),
    lines as (
      insert into commitments.financing_installment (commitment_id, position, due_on, amount)
      select id, 1, '2026-03-01', 30 from declared where kind = 'financing'
    ),
    received as (
      insert into ledger.movement (user_id, happened_on, amount, source_actor_id, target_account_id,
                                   reserves_commitment_id)
      select 'first', '2026-02-01', 5, friend.id, checking.id, d.id from declared d, friend, checking
      where d.kind = 'financing'
      returning id, reserves_commitment_id
    ),
    funded as (
      insert into recoveries.reserve_funding (movement_id, commitment_id)
      select id, reserves_commitment_id from received
    )
    insert into advance_share (user_id, commitment_id, debtor_actor_id, amount, per_occurrence)
    select 'first', d.id, friend.id, 10, d.kind = 'subscription' from declared d, friend
    where d.kind <> 'investment_plan'
  `,
    [from, to],
  )
}

test('the list sends as many queries for ten commitments of each kind as for one', async () => {
  await ledger()
  await assertSameQueryCount(() => commitments(me, { activeOnly: false }), addCommitments, 1)
})

test('the list sends as many queries for ten currencies up to date as for one', async () => {
  await ledger()
  const codes = ['USD', 'GBP', 'CHF', 'JPY', 'SEK', 'NOK', 'DKK', 'CAD', 'AUD', 'NZD']
  await assertSameQueryCount(
    () => commitments(me, {}),
    async (from, to) => {
      for (const code of codes.slice(from - 1, to))
        await db()`
          with pair as (
            insert into market.instrument (kind, price_source, price_source_ref, name, symbol, currency)
            values ('currency', 'yahoo', ${`${code}EUR=X`}, ${code}, ${code}, 'EUR') returning id
          )
          insert into market.instrument_price (instrument_id, quoted_on, price)
          select id, '2026-03-13', 0.5 from pair
        `
      await addCommitments(from, to, `(array['${codes.join("','")}'])[n]`)
    },
    1,
  )
  const read = await commitments(me, {})
  assert.equal(new Set(read.commitments.map((c) => c.amount.currency)).size, 11)
  assert.ok(read.commitments.every((c) => c.amountEur))
})

test('a schedule sends as many queries for ten lines as for one', async () => {
  const { financing } = await ledger()
  const { id } = await financing('Sofa', [1])
  await db()`delete from commitments.financing_installment where commitment_id = ${id}`
  await assertSameQueryCount(
    () => financingSchedule(me, { id }),
    async (from, to) => {
      await db()`
        insert into commitments.financing_installment (commitment_id, position, due_on, amount)
        select ${id}, n, date '2026-03-01' + n, 1 from generate_series(${from}::int, ${to}::int) n
      `
    },
    1,
  )
})
