import assert from 'node:assert/strict'
import { after, before, mock, test } from 'node:test'
import { contextFor } from '@abacus/application'
import { auth } from '@abacus/auth'
import { db } from '@abacus/core/db'
import { setupDb, teardownDb, truncateAll } from '../../core/test/helpers.ts'
import { DEMO_TIME_ZONE, TODAY } from './calendar.ts'
import { seedDemo } from './seed.ts'
import { closeAuth, DEMO_EMAIL, DEMO_PASSWORD, OWNED_TABLES } from './user.ts'

before(async () => {
  await setupDb()
  await truncateAll()
  // `nr setup` must work offline, and no test may wait on a price source: the
  // network is down for the whole file, and a rate exists only when a test stores one.
  mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('fetch failed')
  })
})
after(async () => {
  await teardownDb()
  await closeAuth()
})

async function rowsOwnedBy(userId: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {}
  for (const table of OWNED_TABLES) {
    const [row] = await db()<{ count: number }[]>`
      select count(*)::int as count from ${db()(table)} where user_id = ${userId}
    `
    counts[table] = row!.count
  }
  return counts
}

async function commitmentNamed(userId: string, label: string) {
  const [found] = await db()<{ id: string }[]>`
    select id from commitment where user_id = ${userId} and label = ${label}
  `
  return found?.id
}

// Runs first: once a test below stores a rate, this database keeps it.
test('offline with no dollar rate, the demo is written without the subscription in dollars, and says so', async (t) => {
  const warned = t.mock.method(console, 'warn', () => {})

  const userId = await seedDemo()

  assert.equal(await commitmentNamed(userId, 'Hébergement photo'), undefined)
  assert.match(String(warned.mock.calls[0]?.arguments[0]), /dollar/)
  // What is declared after it is there all the same.
  assert.ok(await commitmentNamed(userId, 'Cuisine équipée'))
})

test('with a dollar rate stored, the subscription billed in dollars is paid up to yesterday', async () => {
  const [pair] = await db()<{ id: string }[]>`
    insert into market.instrument (kind, price_source, price_source_ref, name, symbol, currency)
    values ('currency', 'yahoo', 'USDEUR=X', 'USD/EUR', 'USD', 'EUR')
    returning id
  `
  await db()`
    insert into market.instrument_price (instrument_id, quoted_on, price) values (${pair!.id}, ${TODAY}, 0.92)
  `

  const userId = await seedDemo()

  const id = await commitmentNamed(userId, 'Hébergement photo')
  const paid = await db()<{ originalCurrency: string; amount: string }[]>`
    select original_currency, amount from movement where commitment_id = ${id!}
  `
  assert.ok(paid.length >= 4)
  assert.deepEqual([...new Set(paid.map((m) => `${m.originalCurrency} ${m.amount}`))], ['USD 11.08'])
})

test('the demo holds the commitment cases a screen is checked on', async () => {
  const userId = await seedDemo()

  const kitchen = await commitmentNamed(userId, 'Cuisine équipée')
  const lines = await db()<{ amount: string; dueOn: string; paid: boolean }[]>`
    select amount, due_on, movement_id is not null as paid
    from financing_installment where commitment_id = ${kitchen!} order by position
  `
  assert.equal(new Set(lines.map((l) => l.amount)).size, 4)
  assert.equal(new Set(lines.map((l) => l.dueOn.slice(8))).size, 4)
  assert.deepEqual(
    lines.map((l) => l.paid),
    [true, false, false, false],
  )
  const [share] = await db()<{ perOccurrence: boolean }[]>`
    select per_occurrence from advance_share where commitment_id = ${kitchen!}
  `
  assert.equal(share?.perOccurrence, true)

  const [biweekly] = await db()<{ count: number }[]>`
    select count(*)::int as count from commitment
    where user_id = ${userId} and period_unit = 'week' and period_count = 2
  `
  assert.equal(biweekly!.count, 1)

  const [move] = await db()<{ count: number }[]>`
    select count(*)::int as count from commitment_event e join commitment c on c.id = e.commitment_id
    where c.user_id = ${userId} and e.type = 'account_changed' and e.occurred_on > ${TODAY}
  `
  assert.equal(move!.count, 1)
})

// The seed breaks whenever a domain rule it relies on changes; this is where
// that shows, rather than at the next worktree creation.
test('the demo data writes through every service, and a second run rewrites it whole', async () => {
  const userId = await seedDemo()
  const first = await rowsOwnedBy(userId)
  assert.ok(first.movement! > 0)

  assert.equal(await seedDemo(), userId)
  assert.deepEqual(await rowsOwnedBy(userId), first)
})

test('the demo person has settled the time zone its dates are read in, whatever they had settled before', async () => {
  const userId = await seedDemo()
  await db()`update identity.user_preference set time_zone = 'Pacific/Auckland' where user_id = ${userId}`
  await seedDemo()
  assert.equal((await contextFor(userId)).timeZone, DEMO_TIME_ZONE)
})

test('the demo account signs in with the credentials AGENTS.md gives', async () => {
  const { user } = await auth.api.signInEmail({ body: { email: DEMO_EMAIL, password: DEMO_PASSWORD } })
  assert.equal(user.email, DEMO_EMAIL)
})
