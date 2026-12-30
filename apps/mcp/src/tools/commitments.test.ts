import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import {
  type Context,
  contextFor,
  createAccount,
  createActor,
  createCategory,
  createFinancing,
  createSubscription,
  listActors,
} from '@abacus/application'
import { db } from '@abacus/core/db'
import { createActivity } from '@abacus/core/services/catalog'
import { declareAsset } from '@abacus/core/services/investments'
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

interface Line {
  label: string
  payee?: string
  category?: string
  activity?: string
  monthlyExpectedRefund?: { amount: string; currency: string }
}

async function commitments(userId: string): Promise<Line[]> {
  const reply = await call(userId, 'list_commitments', { sortBy: 'label' })
  assert.equal(reply.isError, false, reply.text)
  const { commitments } = reply.json() as { commitments: Line[] }
  return commitments.map(({ label, payee, category, activity, monthlyExpectedRefund }) => ({
    label,
    payee,
    category,
    activity,
    monthlyExpectedRefund,
  }))
}

test('list_commitments says who a commitment pays, how it is filed, and what comes back a month', async () => {
  const userId = await seedUser()
  const person = await contextFor(userId)
  const account = await createAccount(person, {
    name: 'Courant',
    behavior: 'payment',
    openingBalance: '500',
    openedOn: '2026-01-01',
  })
  const leisure = await createCategory(person, { name: 'Loisirs' })
  const workshop = await createActivity(userId, { name: 'Atelier' })
  const stream = await createActor(person, { name: 'Streamflix' })
  const gym = await createActor(person, { name: 'Salle' })
  const shop = await createActor(person, { name: 'Magasin' })
  const paul = await createActor(person, { name: 'Paul' })
  await createSubscription(person, {
    label: 'Streaming',
    actor: { id: stream.id },
    accountId: account.id,
    categoryId: leisure.id,
    activityId: workshop.id,
    amount: '15',
    periodUnit: 'month',
    firstDueOn: '2026-03-05',
    refundShares: [{ debtor: { id: paul.id }, amount: '5' }],
  })
  // Billed once a year: what comes back is said a month, like the cost.
  await createSubscription(person, {
    label: 'Sport',
    actor: { id: gym.id },
    accountId: account.id,
    amount: '240',
    periodUnit: 'year',
    firstDueOn: '2026-09-01',
    refundShares: [{ debtor: { id: paul.id }, amount: '60' }],
  })
  await createFinancing(person, {
    label: 'Canapé',
    actor: { id: shop.id },
    accountId: account.id,
    installmentsTotal: 3,
    totalAmount: '900',
    firstDueOn: '2026-10-10',
  })
  assert.deepEqual(await commitments(userId), [
    {
      label: 'Canapé',
      payee: 'Magasin',
      category: undefined,
      activity: undefined,
      monthlyExpectedRefund: undefined,
    },
    {
      label: 'Sport',
      payee: 'Salle',
      category: undefined,
      activity: undefined,
      monthlyExpectedRefund: { amount: '5.00', currency: 'EUR' },
    },
    {
      label: 'Streaming',
      payee: 'Streamflix',
      category: 'Loisirs',
      activity: 'Atelier',
      monthlyExpectedRefund: { amount: '5.00', currency: 'EUR' },
    },
  ])
})

test('a judgment note is counted in characters: 500 emojis are kept, 501 refused', async () => {
  const userId = await seedUser()
  const person = await contextFor(userId)
  const account = await createAccount(person, {
    name: 'Courant',
    behavior: 'payment',
    openedOn: '2026-03-01',
  })
  const provider = await createActor(person, { name: 'Diffuseur' })
  await createSubscription(person, {
    label: 'Streaming',
    actor: { id: provider.id },
    accountId: account.id,
    amount: '12',
    periodUnit: 'month',
    firstDueOn: '2026-03-05',
  })
  const judge = (judgmentNote: string) =>
    call(userId, 'manage_subscription', {
      action: 'set_judgment',
      commitment: 'Streaming',
      judgment: 'reducible',
      judgmentNote,
    })
  const note = '🙂'.repeat(500)
  const kept = await judge(note)
  assert.equal(kept.isError, false, kept.text)
  assert.equal((await judge(`${note}🙂`)).isError, true)
})

/** Someone with an account, and a shop that bills them. */
async function buyer() {
  const userId = await seedUser()
  const person = await contextFor(userId)
  const account = await createAccount(person, {
    name: 'Courant',
    behavior: 'payment',
    openedOn: '2026-01-01',
  })
  const shop = await createActor(person, { name: 'Magasin' })
  const terms = { actor: { id: shop.id }, accountId: account.id }
  return {
    userId,
    person,
    subscribe: (label: string) =>
      createSubscription(person, {
        ...terms,
        label,
        amount: '12',
        periodUnit: 'month',
        firstDueOn: '2026-03-05',
      }),
    /** Pays for a sofa in installments of these amounts, the first on March 5th, one a month. */
    finance: (...amounts: [string, string, string]) =>
      createFinancing(person, {
        ...terms,
        label: 'Canapé',
        installmentsTotal: amounts.length,
        firstDueOn: '2026-03-05',
        installments: amounts.map((amount, index) => ({ dueOn: `2026-0${3 + index}-05`, amount })),
      }),
  }
}

interface Settled {
  commitment: string
  ok?: false
  error?: string
  skipped?: true
  settledDueOn?: string
  nextDueOn?: string
  amount?: number
  expected?: number
  reference?: string
}

async function settle(userId: string, ...items: Record<string, unknown>[]): Promise<Settled[]> {
  const reply = await call(userId, 'confirm_due_movements', {
    items: items.map((item) => ({ action: 'confirm', ...item })),
  })
  assert.equal(reply.isError, false, reply.text)
  return (reply.json() as { results: Settled[] }).results
}

const names = async (person: Context) => (await listActors(person, {})).actors.map((actor) => actor.name)

test('confirm_due_movements settles the lines around one that is refused', async () => {
  const { userId, subscribe, finance } = await buyer()
  await subscribe('Before')
  await finance('100', '150', '150')
  await subscribe('After')
  const [before, refused, after] = await settle(
    userId,
    { commitment: 'Before' },
    { commitment: 'Canapé', action: 'skip' },
    { commitment: 'After' },
  )
  assert.equal(before?.settledDueOn, '2026-03-05')
  assert.deepEqual(refused, { commitment: 'Canapé', ok: false, error: REFUSALS.cannot_skip_financing })
  assert.equal(after?.settledDueOn, '2026-03-05')
})

test('confirm_due_movements expects of an installment what its own line says', async () => {
  const { userId, finance } = await buyer()
  await finance('100', '150', '150')
  const [, asPlanned, less] = await settle(
    userId,
    { commitment: 'Canapé' },
    { commitment: 'Canapé', amount: 150 },
    { commitment: 'Canapé', amount: 100 },
  )
  assert.deepEqual(
    [asPlanned?.amount, asPlanned?.expected, asPlanned?.reference],
    [150, undefined, undefined],
  )
  assert.deepEqual([less?.amount, less?.expected], [100, 150])
})

test('an installment paid at another amount changes none to come, and the answer says what does', async () => {
  const { userId, finance } = await buyer()
  await finance('100', '150', '150')
  const [asNewNorm, once, last] = await settle(
    userId,
    { commitment: 'Canapé', amount: 120, amountIsTheNewNorm: true },
    { commitment: 'Canapé', amount: 140 },
    { commitment: 'Canapé' },
  )
  assert.deepEqual([asNewNorm?.amount, asNewNorm?.expected], [120, 100])
  assert.deepEqual([once?.amount, once?.expected], [140, 150])
  for (const { reference } of [asNewNorm!, once!]) {
    assert.match(reference ?? '', /^The installments to come are unchanged: .*manage_financing_schedule\.$/)
    assert.doesNotMatch(reference ?? '', /amountIsTheNewNorm/)
  }
  assert.deepEqual([last?.amount, last?.expected], [150, undefined])
})

test('a new usual amount on a subscription is recorded, and the next occurrence expects it', async () => {
  const { userId, subscribe } = await buyer()
  await subscribe('Streaming')
  const [first, second] = await settle(
    userId,
    { commitment: 'Streaming', amount: 14, amountIsTheNewNorm: true },
    { commitment: 'Streaming' },
  )
  assert.equal(first?.expected, 12)
  assert.equal(first?.reference, 'Updated to 14 EUR and recorded as a dated price change.')
  assert.deepEqual([second?.amount, second?.expected], [14, undefined])
})

test('the same commitment twice settles two occurrences, or one when both lines name the same day', async () => {
  const { userId, subscribe } = await buyer()
  await subscribe('Streaming')
  const twice = await settle(userId, { commitment: 'Streaming' }, { commitment: 'Streaming' })
  assert.deepEqual(
    twice.map(({ settledDueOn }) => settledDueOn),
    ['2026-03-05', '2026-04-05'],
  )

  const named = { commitment: 'Streaming', dueOn: '2026-05-05' }
  const [settled, again] = await settle(userId, named, named)
  assert.equal(settled?.settledDueOn, '2026-05-05')
  // What is due next is what the caller needs to go on.
  assert.deepEqual(again, {
    commitment: 'Streaming',
    ok: false,
    error: REFUSALS.occurrence_settled,
    nextDueOn: '2026-06-05',
  })
})

test('an occurrence named by its day is skipped once, and never before an older one', async () => {
  const { userId, subscribe } = await buyer()
  await subscribe('Streaming')
  const skip = { commitment: 'Streaming', action: 'skip' }
  const [tooEarly, skipped, again] = await settle(
    userId,
    { ...skip, dueOn: '2026-04-05' },
    { ...skip, dueOn: '2026-03-05' },
    { ...skip, dueOn: '2026-03-05' },
  )
  assert.deepEqual([tooEarly?.error, tooEarly?.nextDueOn], [REFUSALS.occurrence_not_next, '2026-03-05'])
  assert.deepEqual(skipped, { commitment: 'Streaming', skipped: true, nextDueOn: '2026-04-05' })
  assert.deepEqual([again?.error, again?.nextDueOn], [REFUSALS.occurrence_settled, '2026-04-05'])
})

test('a day that does not exist refuses its own line only', async () => {
  const { userId, subscribe } = await buyer()
  await subscribe('Streaming')
  await subscribe('Musique')
  const [wrong, right] = await settle(
    userId,
    { commitment: 'Streaming', dueOn: '2026-02-30' },
    { commitment: 'Musique', dueOn: '2026-03-05' },
  )
  assert.equal(wrong?.ok, false)
  assert.equal(right?.settledDueOn, '2026-03-05')
})

test('the amount of a financing changes with its schedule, never as a price', async () => {
  const { userId, finance } = await buyer()
  await finance('100', '150', '150')
  for (const [tool, action] of [
    ['manage_subscription', 'change_price'],
    ['manage_investment_plan', 'change_amount'],
  ] as const) {
    const reply = await call(userId, tool, { action, commitment: 'Canapé', amount: 200 })
    assert.equal(reply.isError, true, tool)
    assert.equal(reply.text, REFUSALS.financing_price_is_its_schedule, tool)
  }
  const shown = await call(userId, 'manage_financing_schedule', { action: 'show', commitment: 'Canapé' })
  const { totalAmount, installments } = shown.json() as {
    totalAmount: number
    installments: { amount: number }[]
  }
  assert.deepEqual([totalAmount, installments.map(({ amount }) => amount)], [400, [100, 150, 150]])
})

test('an installment id the financing does not have is answered with how to read the current ones', async () => {
  const { userId, finance } = await buyer()
  await finance('100', '150', '150')
  for (const id of ['not-an-id', '00000000-0000-4000-8000-000000000000']) {
    const reply = await call(userId, 'manage_financing_schedule', {
      action: 'revise',
      commitment: 'Canapé',
      installments: [{ id, dueOn: '2026-03-05', amount: 400 }],
    })
    assert.equal(reply.isError, true, id)
    assert.equal(reply.text, REFUSALS.installment_not_found, id)
  }
})

test('update_commitment restates who pays a commitment back, then drops them all', async () => {
  const { userId, person, subscribe, finance } = await buyer()
  await subscribe('Presse')
  await finance('100', '150', '150')
  for (const name of ['Paul', 'Nora']) await createActor(person, { name })
  const owed = async (label: string) => {
    const { commitments } = (await call(userId, 'list_commitments', {})).json() as {
      commitments: { label: string; expectedRefunds?: { from: string; amount: number; onTotal?: true }[] }[]
    }
    return commitments.find((commitment) => commitment.label === label)?.expectedRefunds
  }
  const restate = async (commitment: string, expectedRefunds: unknown) => {
    const { isError, text } = await call(userId, 'update_commitment', { commitment, expectedRefunds })
    assert.equal(isError, false, text)
    return await owed(commitment)
  }

  const [paul, nora] = [
    { from: 'Paul', amount: 4 },
    { from: 'Nora', amount: 3.5 },
  ]
  assert.deepEqual(await restate('Presse', [paul, nora]), [paul, nora])
  // Restated whole: who is left out owes nothing any more.
  assert.deepEqual(await restate('Presse', [{ ...nora, amount: 6 }]), [{ ...nora, amount: 6 }])

  // Of a financing, each on its own footing: a part of every installment, or of the whole.
  const onBoth = [paul, { from: 'Nora', amount: 120, onTotal: true }]
  assert.deepEqual(await restate('Canapé', onBoth), onBoth)

  // Nobody is created by a correction, and what was stated stays.
  const unknown = await call(userId, 'update_commitment', {
    commitment: 'Canapé',
    expectedRefunds: [{ from: 'Pauline', amount: 5 }],
  })
  assert.equal(unknown.isError, true)
  assert.match(unknown.text, /^Unknown actor "Pauline"/)
  assert.deepEqual(await owed('Canapé'), onBoth)

  assert.equal(await restate('Canapé', 'none'), undefined)
  assert.equal(await restate('Presse', 'none'), undefined)
})

test('a scheduled placement stays in euros', async () => {
  const { userId, person } = await buyer()
  await createAccount(person, { name: 'Titres', behavior: 'investment', openedOn: '2026-01-01' })
  await declareAsset(userId, { name: 'Monde' })
  const created = await call(userId, 'manage_investment_plan', {
    action: 'create',
    label: 'Versement Monde',
    account: 'Courant',
    targetAccount: 'Titres',
    asset: 'Monde',
    amount: 200,
    firstDueOn: '2026-03-05',
  })
  assert.equal(created.isError, false, created.text)
  const reply = await call(userId, 'manage_subscription', {
    action: 'change_price',
    commitment: 'Versement Monde',
    amount: 250,
    currency: 'USD',
  })
  assert.equal(reply.isError, true)
  assert.equal(reply.text, REFUSALS.plan_stays_eur)
})

test('a commitment creates the actors it names, and none when it is refused', async () => {
  const { userId, person } = await buyer()
  const subscription = {
    action: 'create',
    label: 'Transport',
    actor: 'Régie',
    account: 'Courant',
    amount: 80,
    firstDueOn: '2026-03-05',
    expectedRefunds: [{ from: 'Employeur', amount: 40 }],
  }
  const financing = {
    label: 'Vélo',
    actor: 'Cycles',
    account: 'Courant',
    totalAmount: 900,
    installmentsTotal: 3,
    firstDueOn: '2026-03-05',
    expectedRefunds: [{ from: 'Colocataire', amount: 100 }],
  }
  const known = await names(person)
  for (const [tool, args] of [
    ['manage_subscription', { ...subscription, account: 'Joint' }],
    ['manage_subscription', { ...subscription, card: 'Gold' }],
    ['manage_subscription', { ...subscription, expectedRefunds: [{ from: 'Employeur', amount: 90 }] }],
    ['declare_financing', { ...financing, account: 'Joint' }],
    ['declare_financing', { ...financing, card: 'Gold' }],
    ['declare_financing', { ...financing, expectedRefunds: [{ from: 'Colocataire', amount: 400 }] }],
  ] as const) {
    assert.equal((await call(userId, tool, args)).isError, true, JSON.stringify(args))
    assert.deepEqual(await names(person), known, JSON.stringify(args))
  }

  for (const [tool, args] of [
    ['manage_subscription', subscription],
    ['declare_financing', financing],
  ] as const) {
    const reply = await call(userId, tool, args)
    assert.equal(reply.isError, false, reply.text)
  }
  assert.deepEqual(
    (await names(person)).sort(),
    [...known, 'Régie', 'Employeur', 'Cycles', 'Colocataire'].sort(),
  )
})

test('a commitment whose currency has no known rate costs nothing a month rather than a guess', async (t) => {
  const { userId, subscribe } = await buyer()
  const { commitment } = await subscribe('Logiciel')
  // Written straight in the base, and no source answers: its rate is unknown.
  t.mock.method(globalThis, 'fetch', () => Promise.reject(new Error('no network in tests')))
  await db()`update commitment set currency = 'USD' where id = ${commitment.id}`
  const reply = await call(userId, 'list_commitments', {})
  assert.equal(reply.isError, false, reply.text)
  const { commitments } = reply.json() as { commitments: { amount: number; monthlyEquivalent: number }[] }
  assert.deepEqual(
    commitments.map(({ amount, monthlyEquivalent }) => [amount, monthlyEquivalent]),
    [[12, 0]],
  )
})
