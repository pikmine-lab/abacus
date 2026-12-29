import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import type { Quote } from '@abacus/market'
import { db } from '../src/db/client.ts'
import type { DomainError } from '../src/domain/errors.ts'
import { createAccount } from '../src/services/accounts.ts'
import {
  declareAsset,
  portfolio,
  positions,
  recordOperations,
  refreshQuotes,
  setManualPrice,
} from '../src/services/investments.ts'
import { declareMovement } from '../src/services/movements.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

const WORLD = {
  kind: 'security' as const,
  priceSource: 'yahoo' as const,
  priceSourceRef: 'CW8.PA',
  name: 'Amundi MSCI World',
}

/** A fetcher that counts its calls, so the freshness bound can be observed. */
function stubFetcher(quote: Partial<Quote> = {}) {
  const calls: string[] = []
  const fetcher = async (_source: 'yahoo' | 'coingecko', reference: string): Promise<Quote> => {
    calls.push(reference)
    return {
      price: '700',
      currency: 'EUR',
      quotedAt: new Date('2026-08-21T15:35:00Z'),
      marketOpen: true,
      ...quote,
    }
  }
  return { fetcher, calls }
}

test('a refreshed price values the position, and the freshness bound stops the next call', async () => {
  const user = await seedUser()
  const pea = await createAccount({ userId: user, name: 'PEA', behavior: 'investment' })
  const world = await declareAsset(user, { name: 'World', instrument: WORLD })
  await recordOperations(user, [
    {
      accountId: pea.id,
      assetId: world.id,
      type: 'buy',
      quantity: 2,
      amount: 1300,
      operatedOn: '2026-08-05',
    },
  ])

  const { fetcher, calls } = stubFetcher()
  await refreshQuotes(user, fetcher)
  assert.deepEqual(calls, ['CW8.PA'])

  const [position] = await positions(user)
  assert.equal(position!.price, '700.00000000')
  assert.equal(position!.value, '1400.00')
  assert.equal(position!.gain, '100.00') // 1400 held against 1300 paid
  assert.equal(position!.manualPrice, false)
  assert.ok(position!.pricedAt instanceof Date)

  // Asked again straight away: the price cannot have moved by more than the
  // licence delay, so no second call goes out.
  await refreshQuotes(user, fetcher)
  assert.deepEqual(calls, ['CW8.PA'])
})

/** Daily closes per reference: the instrument's own, and the pair's. */
function stubHistories(byRef: Record<string, { quotedOn: string; price: string }[]>) {
  const calls: string[] = []
  return {
    calls,
    history: async (_source: string, reference: string) => {
      calls.push(reference)
      return byRef[reference] ?? []
    },
  }
}

test('a foreign quote converts to euros at its day rate, history close by close', async () => {
  const user = await seedUser()
  const cto = await createAccount({ userId: user, name: 'CTO', behavior: 'investment' })
  const apple = await declareAsset(user, {
    name: 'Apple',
    instrument: { ...WORLD, priceSourceRef: 'AAPL', name: 'Apple Inc.' },
  })
  await recordOperations(user, [
    { accountId: cto.id, assetId: apple.id, type: 'buy', quantity: 1, amount: 250, operatedOn: '2026-08-05' },
  ])

  const { fetcher } = stubFetcher({ currency: 'USD', price: '300' })
  const { history, calls } = stubHistories({
    AAPL: [
      { quotedOn: '2026-08-19', price: '200' },
      // A close on a day the pair never quoted: skipped, never guessed.
      { quotedOn: '2026-06-01', price: '100' },
    ],
    'USDEUR=X': [
      { quotedOn: '2026-08-18', price: '0.8' },
      { quotedOn: '2026-08-21', price: '0.85' },
    ],
  })
  await refreshQuotes(user, fetcher, history)

  // The spot converts at the last pair close; the position is valued in euros.
  const [position] = await positions(user)
  assert.equal(position!.price, '255.00000000')
  assert.equal(position!.value, '255.00')

  // The backfilled close converts at its own day's rate (0.8, not 0.85), and
  // the uncovered day is a missing point, not a wrong one.
  const rows = await db()<{ quotedOn: string; price: string }[]>`
    select p.quoted_on, p.price from instrument_price p
    join instrument i on i.id = p.instrument_id
    where i.price_source_ref = 'AAPL' order by p.quoted_on
  `
  assert.deepEqual(
    rows.map((r) => [r.quotedOn, Number(r.price)]),
    [
      ['2026-08-19', 160],
      ['2026-08-21', 255],
    ],
  )
  // The venue's currency is learnt from the quote itself.
  const [instrument] = await db()<{ currency: string }[]>`
    select currency from instrument where price_source_ref = 'AAPL'
  `
  assert.equal(instrument!.currency, 'USD')
  assert.deepEqual(calls.sort(), ['AAPL', 'USDEUR=X'])
})

test('a foreign quote with no usable rate leaves the position unpriced', async () => {
  const user = await seedUser()
  const cto = await createAccount({ userId: user, name: 'CTO', behavior: 'investment' })
  const apple = await declareAsset(user, {
    name: 'Apple',
    instrument: { ...WORLD, priceSourceRef: 'AAPL', name: 'Apple Inc.' },
  })
  await recordOperations(user, [
    { accountId: cto.id, assetId: apple.id, type: 'buy', quantity: 1, amount: 250, operatedOn: '2026-08-05' },
  ])

  const { fetcher } = stubFetcher({ currency: 'USD', price: '309' })
  const { history } = stubHistories({})
  await refreshQuotes(user, fetcher, history)
  const [position] = await positions(user)
  assert.equal(position!.price, null)
  assert.equal(position!.value, null)
})

test('a source that fails leaves the read standing', async () => {
  const user = await seedUser()
  const pea = await createAccount({ userId: user, name: 'PEA', behavior: 'investment' })
  const world = await declareAsset(user, { name: 'World', instrument: WORLD })
  await recordOperations(user, [
    { accountId: pea.id, assetId: world.id, type: 'buy', quantity: 1, amount: 650, operatedOn: '2026-08-05' },
  ])
  await refreshQuotes(user, async () => {
    throw new Error('Yahoo answered 429')
  })
  const [position] = await positions(user)
  assert.equal(position!.price, null)
  assert.equal(position!.costBasis, '650.00')
})

test('what no source quotes takes a hand-typed price, and a quoted asset refuses one', async () => {
  const user = await seedUser()
  const pea = await createAccount({ userId: user, name: 'PEA', behavior: 'investment' })
  const scpi = await declareAsset(user, { name: 'SCPI' })
  const world = await declareAsset(user, { name: 'World', instrument: WORLD })
  await recordOperations(user, [
    {
      accountId: pea.id,
      assetId: scpi.id,
      type: 'buy',
      quantity: 10,
      amount: 1000,
      operatedOn: '2026-01-05',
    },
  ])

  await setManualPrice(user, scpi.id, 105, '2026-08-20')
  const [position] = await positions(user)
  assert.equal(position!.value, '1050.00')
  assert.equal(position!.manualPrice, true)

  await assert.rejects(
    setManualPrice(user, world.id, 700, '2026-08-20'),
    (e: DomainError) => e.code === 'asset_is_quoted',
  )
})

test('the account return includes dividends and fees, and says nothing when a price is missing', async () => {
  const user = await seedUser()
  const checking = await createAccount({ userId: user, name: 'Courant', behavior: 'payment' })
  const pea = await createAccount({ userId: user, name: 'PEA', behavior: 'investment' })
  const world = await declareAsset(user, { name: 'World', instrument: WORLD })
  const scpi = await declareAsset(user, { name: 'SCPI' })

  await declareMovement(user, {
    happenedOn: '2026-08-01',
    amount: 2000,
    sourceAccountId: checking.id,
    targetAccountId: pea.id,
  })
  await recordOperations(user, [
    {
      accountId: pea.id,
      assetId: world.id,
      type: 'buy',
      quantity: 2,
      amount: 1300,
      operatedOn: '2026-08-05',
    },
    { accountId: pea.id, type: 'fee', amount: 10, operatedOn: '2026-08-05' },
    { accountId: pea.id, assetId: world.id, type: 'dividend', amount: 30, operatedOn: '2026-08-12' },
    { accountId: pea.id, assetId: scpi.id, type: 'buy', quantity: 1, amount: 500, operatedOn: '2026-08-13' },
  ])

  const { fetcher } = stubFetcher()
  await refreshQuotes(user, fetcher)

  // The SCPI has no price yet, so the account cannot state a return.
  const [partial] = await portfolio(user)
  assert.equal(partial!.unpriced, 1)
  assert.equal(partial!.totalReturn, null)
  assert.equal(partial!.netContributions, '2000.00')

  await setManualPrice(user, scpi.id, 520, '2026-08-20')
  const [whole] = await portfolio(user)
  assert.equal(whole!.unpriced, 0)
  // Cash 220 (2000 - 1300 - 10 + 30 - 500), holdings 1400 + 520 = 1920.
  assert.equal(whole!.cash, '220.00')
  assert.equal(whole!.value, '2140.00')
  // 140 above the 2000 put in: 100 of unrealized gain on the ETF, 20 on the
  // SCPI, 30 of dividend received, 10 of fees paid.
  assert.equal(whole!.totalReturn, '140.00')
})

test('a refreshed price types the instrument it prices, once', async () => {
  const user = await seedUser()
  const pea = await createAccount({ userId: user, name: 'PEA', behavior: 'investment' })
  // Declared as a plain security, which is every instrument stored before its
  // nature existed: quoted, nature unknown, so it reads as "other".
  const world = await declareAsset(user, { name: 'World', instrument: WORLD })
  await recordOperations(user, [
    {
      accountId: pea.id,
      assetId: world.id,
      type: 'buy',
      quantity: 2,
      amount: 1300,
      operatedOn: '2026-08-05',
    },
  ])
  const before = await positions(user)
  assert.equal(before[0]!.nature, 'other')

  const { fetcher } = stubFetcher({ kind: 'fund' })
  await refreshQuotes(user, fetcher)

  const after = await positions(user)
  assert.equal(after[0]!.nature, 'fund')
  // The instrument is shared, so it is the instrument that got typed: a second
  // holder of the same fund reads it typed without refreshing anything.
  const [instrument] = await db()`select kind from instrument where price_source_ref = 'CW8.PA'`
  assert.equal(instrument!.kind, 'fund')
})
