import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, mock, test } from 'node:test'
import { setTimeZone } from '@abacus/identity'
import { type AssetSaid, declareAsset, type OperationSaid, recordOperations } from '@abacus/investments'
import { upsertInstrument } from '@abacus/market'
import { type CalendarDate, closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { settleCash } from '../gestures/operation.shared.ts'
import {
  type Context,
  contextFor,
  createAccount,
  createActor,
  declareMovement,
  portfolio,
  Refusal,
} from '../index.ts'
import { assertSameQueryCount } from '../query-count.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
    await tx`delete from market.instrument`
  })

const day = (text: string) => text as CalendarDate
const eur = (amount: string) => ({ amount, currency: 'EUR' })

let me: Context
let other: Context

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  me = { ...(await contextFor('first')), today: day('2026-08-22') }
  other = { ...(await contextFor('second')), today: day('2026-08-22') }
})
afterEach(() => mock.reset())
after(async () => {
  await empty()
  await closeDb()
})

const broker = async (name = 'Broker', person = me) =>
  (await createAccount(person, { name, behavior: 'investment' })).id

const asset = (said: AssetSaid, person = me) =>
  inTransaction(async (tx) => (await declareAsset(tx, person.userId, said)).id)

const quoted = (name: string, reference: string, person = me) =>
  inTransaction(async (tx) => {
    const instrument = await upsertInstrument(tx, {
      kind: 'security',
      priceSource: 'yahoo',
      priceSourceRef: reference,
      name: `${name} plc`,
    })
    return (await declareAsset(tx, person.userId, { name, instrument })).id
  })

const record = (said: OperationSaid[], person = me) =>
  inTransaction(async (tx) => {
    const { cash } = await recordOperations(tx, person.userId, said)
    await settleCash(tx, person.userId, cash)
  })

const buy = (accountId: string, assetId: string, quantity: string, amount: string): OperationSaid => ({
  ...{ accountId, assetId, quantity, amount },
  type: 'buy',
  operatedOn: day('2026-08-05'),
})

const pricedByHand = (id: string, price: string) => db()`
  update investments.asset set manual_price = ${price}, manual_priced_on = '2026-08-20' where id = ${id}
`

/** What Yahoo says of a reference: its price, and the closes of its past year. */
interface Said {
  price: number
  currency?: string
  type?: string
  closes?: Record<string, number>
}

const seconds = (moment: string) => Date.parse(moment) / 1000

/** Yahoo, answering this and failing on the rest, with what it was asked; `waiting` runs before each answer. */
function yahoo(known: Record<string, Said>, waiting: () => Promise<unknown> = async () => {}) {
  const asked: string[] = []
  mock.method(globalThis, 'fetch', async (address: string) => {
    const url = new URL(address)
    const reference = decodeURIComponent(url.pathname.split('/').at(-1)!)
    const range = url.searchParams.get('range')
    asked.push(`${reference} ${range}`)
    await waiting()
    const said = known[reference]
    if (!said) return new Response('{}', { status: 429 })
    const { price, currency = 'EUR', type, closes = {} } = said
    const meta = {
      ...{ regularMarketPrice: price, currency, instrumentType: type },
      regularMarketTime: seconds('2026-08-21T15:35:00Z'),
    }
    const timestamp = Object.keys(closes).map((on) => seconds(`${on}T12:00:00Z`))
    const adjclose = [{ adjclose: Object.values(closes) }]
    return Response.json({ chart: { result: [{ meta, timestamp, indicators: { adjclose } }] } })
  })
  return asked
}

test('everything held is said account by account and altogether, in euros', async () => {
  const first = await broker('Broker')
  const second = await broker('Savings fund')
  const shop = await createActor(me, { name: 'Employer' })
  const fund = await asset({ name: 'Index fund', nature: 'fund' })
  const house = await asset({ name: 'House', nature: 'real_estate' })
  await pricedByHand(fund, '105.5')
  await declareMovement(me, {
    happenedOn: '2026-08-01',
    amount: '2000',
    sourceActor: { id: shop.id },
    targetAccountId: first,
  })
  await record([
    buy(first, fund, '10', '1000'),
    { ...buy(first, fund, '0', '30'), type: 'dividend', quantity: undefined } as unknown as OperationSaid,
    buy(second, fund, '5', '600'),
    buy(second, house, '1', '300'),
  ])

  const typed = { pricedAt: new Date('2026-08-20T00:00:00Z'), manualPrice: true }
  const index = {
    assetId: fund,
    assetName: 'Index fund',
    nature: 'fund',
    price: eur('105.50000000'),
    ...typed,
  }
  const onFirst = {
    ...index,
    accountId: first,
    quantity: '10.00000000',
    averageCost: eur('100.00000000'),
    costBasis: eur('1000.00'),
    value: eur('1055.00'),
    gain: eur('55.00'),
  }
  const onSecond = {
    ...index,
    accountId: second,
    quantity: '5.00000000',
    averageCost: eur('120.00000000'),
    costBasis: eur('600.00'),
    value: eur('527.50'),
    gain: eur('-72.50'),
  }
  const home = {
    assetId: house,
    accountId: second,
    assetName: 'House',
    nature: 'real_estate',
    quantity: '1.00000000',
    averageCost: eur('300.00000000'),
    costBasis: eur('300.00'),
    price: null,
    pricedAt: null,
    manualPrice: false,
    value: null,
    gain: null,
  }
  const funds = { nature: 'fund', unpriced: 0 }
  const homes = {
    nature: 'real_estate',
    positions: [home],
    value: eur('0.00'),
    costBasis: eur('300.00'),
    gain: null,
    unpriced: 1,
  }
  const { accountId: _, ...unplaced } = home

  assert.deepEqual(await portfolio(me, {}), {
    accounts: [
      {
        accountId: first,
        name: 'Broker',
        value: eur('2085.00'),
        cash: eur('1030.00'),
        holdings: eur('1055.00'),
        costBasis: eur('1000.00'),
        gain: eur('55.00'),
        netContributions: eur('2000.00'),
        totalReturn: eur('85.00'),
        unpriced: 0,
        positionCount: 1,
        positions: [onFirst],
        masses: [
          {
            ...funds,
            positions: [onFirst],
            value: eur('1055.00'),
            costBasis: eur('1000.00'),
            gain: eur('55.00'),
          },
        ],
      },
      {
        accountId: second,
        name: 'Savings fund',
        value: eur('-372.50'),
        cash: eur('-900.00'),
        holdings: eur('527.50'),
        costBasis: eur('900.00'),
        gain: null,
        netContributions: eur('0.00'),
        totalReturn: null,
        unpriced: 1,
        positionCount: 2,
        positions: [onSecond, home],
        masses: [
          {
            ...funds,
            positions: [onSecond],
            value: eur('527.50'),
            costBasis: eur('600.00'),
            gain: eur('-72.50'),
          },
          homes,
        ],
      },
    ],
    masses: [
      {
        ...funds,
        positions: [onFirst, onSecond],
        value: eur('1582.50'),
        costBasis: eur('1600.00'),
        gain: eur('-17.50'),
      },
      homes,
    ],
    totals: {
      value: eur('1712.50'),
      cash: eur('130.00'),
      holdings: eur('1582.50'),
      costBasis: eur('1900.00'),
      gain: null,
      netContributions: eur('2000.00'),
      totalReturn: null,
      unpriced: 1,
      positionCount: 3,
    },
    assets: [
      {
        ...index,
        quantity: '15.00000000',
        averageCost: eur('106.66666667'),
        costBasis: eur('1600.00'),
        value: eur('1582.50'),
        gain: eur('-17.50'),
      },
      unplaced,
    ],
    since: '2026-08-05',
  })
})

test('the positions and the assets come in the order asked for, what is worth the most first by default', async () => {
  const account = await broker()
  for (const [name, quantity, price] of [
    ['Apple', '3', '10'],
    ['Bond', '1', '50'],
    ['Coin', '2', '20'],
  ] as const) {
    const id = await asset({ name, nature: 'other' })
    await pricedByHand(id, price)
    await record([buy(account, id, quantity, '35')])
  }
  const orders = async (input: Parameters<typeof portfolio>[1]) => {
    const { accounts, masses, assets } = await portfolio(me, input)
    const names = [
      accounts[0]?.positions,
      accounts[0]?.masses[0]?.positions,
      masses[0]?.positions,
      assets,
    ].map((lines) => lines?.map(({ assetName }) => assetName).join(' '))
    assert.equal(new Set(names).size, 1, JSON.stringify(names))
    return names[0]
  }
  assert.equal(await orders({}), 'Bond Coin Apple')
  assert.equal(await orders({ sort: { field: 'name', direction: 'asc' } }), 'Apple Bond Coin')
  assert.equal(await orders({ sort: { field: 'quantity', direction: 'desc' } }), 'Apple Coin Bond')
  assert.equal(await orders({ sort: { field: 'price', direction: 'asc' } }), 'Apple Coin Bond')
  assert.equal(await orders({ sort: { field: 'gain', direction: 'asc' } }), 'Apple Coin Bond')
})

test('someone who holds nothing reads empty lists and zeros, and nothing of someone else', async () => {
  const account = await broker()
  await record([buy(account, await asset({ name: 'House' }), '1', '100')])
  const zero = eur('0.00')
  assert.deepEqual(await portfolio(other, {}), {
    accounts: [],
    masses: [],
    totals: {
      ...{ value: zero, cash: zero, holdings: zero, costBasis: zero, gain: zero },
      ...{ netContributions: zero, totalReturn: zero, unpriced: 0, positionCount: 0 },
    },
    assets: [],
    since: null,
  })
})

test('a portfolio is read by its owner only, and a call without a person is refused', async () => {
  await assert.rejects(
    portfolio(null as never, {}),
    (error) => error instanceof Refusal && error.code === 'unauthenticated',
  )
})

test('an order that does not exist is refused', async () => {
  for (const sort of [
    { field: 'cost', direction: 'asc' },
    { field: 'name', direction: 'up' },
  ])
    await assert.rejects(
      portfolio(me, { sort } as never),
      (error) => error instanceof Refusal && error.code === 'invalid_input',
    )
})

test('it is read up to the day of the person', async () => {
  // Already November 1st in Auckland, still October 31st in New York.
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-31T23:30:00Z') })
  const account = await broker()
  const bank = await createActor(me, { name: 'Bank' })
  const house = await asset({ name: 'House' })
  await record([{ ...buy(account, house, '1', '100'), operatedOn: day('2026-11-01') }])
  await declareMovement(me, {
    happenedOn: '2026-11-01',
    amount: '500',
    sourceActor: { id: bank.id },
    targetAccountId: account,
  })
  const readFrom = async (timeZone: string) => {
    await setTimeZone(db(), me.userId, timeZone)
    const { totals, assets, since } = await portfolio(await contextFor(me.userId), {})
    return [totals.cash.amount, totals.netContributions.amount, assets.length, since]
  }
  assert.deepEqual(await readFrom('Pacific/Auckland'), ['400.00', '500.00', 1, '2026-11-01'])
  assert.deepEqual(await readFrom('America/New_York'), ['0.00', '0.00', 0, '2026-11-01'])
})

const RECENT = { '2026-08-19': 690 }

test('a price read first values what is held, and is not asked again straight away', async () => {
  const account = await broker()
  await record([buy(account, await quoted('World', 'CW8.PA'), '2', '1300')])
  const asked = yahoo({ 'CW8.PA': { price: 700, closes: { '2026-06-01': 600, ...RECENT } } })

  const [world] = (await portfolio(me, {})).assets
  assert.deepEqual(
    [world?.price, world?.value, world?.gain, world?.manualPrice, world?.pricedAt],
    [eur('700.00000000'), eur('1400.00'), eur('100.00'), false, new Date('2026-08-21T15:35:00Z')],
  )
  assert.deepEqual(asked, ['CW8.PA 1d', 'CW8.PA 1y'])
  await portfolio(me, {})
  assert.deepEqual(asked, ['CW8.PA 1d', 'CW8.PA 1y'])
})

test('what is only followed is asked for too, and what someone else follows is not', async () => {
  await quoted('World', 'CW8.PA')
  await quoted('Theirs', 'OTHER.PA', other)
  const asked = yahoo({ 'CW8.PA': { price: 700, closes: RECENT } })
  await portfolio(me, {})
  assert.deepEqual(asked, ['CW8.PA 1d', 'CW8.PA 1y'])
})

test('a foreign price converts to euros at the rate of its day, its history close by close', async () => {
  const account = await broker()
  await record([buy(account, await quoted('Apple', 'AAPL'), '1', '250')])
  const asked = yahoo({
    // A close on a day the pair never quoted: skipped, never guessed.
    AAPL: { price: 300, currency: 'USD', closes: { '2026-06-01': 100, '2026-08-19': 200 } },
    'USDEUR=X': { price: 0.85, type: 'CURRENCY', closes: { '2026-08-18': 0.8, '2026-08-21': 0.85 } },
  })

  const [apple] = (await portfolio(me, {})).assets
  assert.deepEqual([apple?.price, apple?.value], [eur('255.00000000'), eur('255.00')])
  const closes = await db()<{ quotedOn: string; price: string }[]>`
    select p.quoted_on, p.price from market.instrument_price p
    join market.instrument i on i.id = p.instrument_id
    where i.price_source_ref = 'AAPL' order by p.quoted_on
  `
  // 200 at the rate of its own day, 0.8 and not 0.85.
  assert.deepEqual(
    closes.map(({ quotedOn, price }) => [quotedOn, price]),
    [
      ['2026-08-19', '160.00000000'],
      ['2026-08-21', '255.00000000'],
    ],
  )
  // The currency of the venue is learnt from its price.
  const [instrument] = await db()`select currency from market.instrument where price_source_ref = 'AAPL'`
  assert.equal(instrument?.currency, 'USD')
  assert.deepEqual(asked.sort(), ['AAPL 1d', 'AAPL 1y', 'USDEUR=X 1y'])
})

test('a foreign price without any rate leaves what is held without a price', async () => {
  const account = await broker()
  await record([buy(account, await quoted('Apple', 'AAPL'), '1', '250')])
  yahoo({ AAPL: { price: 309, currency: 'USD' }, 'USDEUR=X': { price: 0.85, type: 'CURRENCY' } })
  const [apple] = (await portfolio(me, {})).assets
  assert.deepEqual([apple?.price, apple?.value, apple?.costBasis], [null, null, eur('250.00')])
})

test('a price types the instrument it prices, for everyone who holds it', async () => {
  const account = await broker()
  await record([buy(account, await quoted('World', 'CW8.PA'), '2', '1300')])
  const theirs = await broker('Broker', other)
  await record([buy(theirs, await quoted('Monde', 'CW8.PA', other), '1', '650')], other)
  const nature = async (person: Context) => (await portfolio(person, {})).assets[0]?.nature

  // Failing, the source types nothing: quoted and not typed yet, it is none of the natures.
  yahoo({})
  assert.equal(await nature(me), 'other')
  mock.reset()
  yahoo({ 'CW8.PA': { price: 700, type: 'ETF', closes: RECENT } })
  assert.equal(await nature(me), 'fund')
  mock.reset()
  yahoo({})
  assert.equal(await nature(other), 'fund')
})

/** Has the price stored grow old enough to be asked for again. */
const outdated = () => db()`update market.instrument_quote set fetched_at = now() - interval '2 days'`

test('a source that fails, answers nonsense or never answers leaves the last price shown', async () => {
  const account = await broker()
  await record([buy(account, await quoted('World', 'CW8.PA'), '2', '1300')])
  yahoo({ 'CW8.PA': { price: 700, closes: RECENT } })
  const before = await portfolio(me, {})
  assert.deepEqual(before.totals.holdings, eur('1400.00'))

  const real = AbortSignal.timeout
  const sources: Record<string, (address: string, init: RequestInit) => Promise<Response>> = {
    'answers 429': async () => new Response('{}', { status: 429 }),
    'is out of reach': async () => {
      throw new TypeError('fetch failed')
    },
    'answers a page': async () => new Response('<html>'),
    'answers nothing of it': async () => Response.json({ chart: { result: null } }),
    'answers a negative price': async () =>
      Response.json({
        chart: {
          result: [{ meta: { regularMarketPrice: -1, regularMarketTime: 1_787_000_000, currency: 'EUR' } }],
        },
      }),
    'never answers': (_address, { signal }) =>
      new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason))),
  }
  for (const [what, answer] of Object.entries(sources)) {
    await outdated()
    mock.reset()
    // The source is given up on after some seconds: as many milliseconds here.
    mock.method(AbortSignal, 'timeout', (ms: number) => real.call(AbortSignal, ms / 100))
    const { mock: asked } = mock.method(globalThis, 'fetch', answer as typeof fetch)
    assert.deepEqual(await portfolio(me, {}), before, what)
    assert.ok(asked.callCount() > 0, what)
  }
})

test('no transaction is open while a source is asked', async () => {
  const account = await broker()
  await record([buy(account, await quoted('World', 'CW8.PA'), '2', '1300')])
  const open: number[] = []
  const asked = yahoo({ 'CW8.PA': { price: 700, closes: RECENT } }, async () => {
    const [row] = await db()<[{ open: number }]>`
      select count(*)::int as open from pg_stat_activity
      where datname = current_database() and state like 'idle in transaction%'
    `
    open.push(row.open)
  })
  await portfolio(me, {})
  assert.deepEqual([asked.length, open], [2, [0, 0]])
})

/** Accounts, and on each an asset of its own, quoted and up to date or priced by hand, and one they all share. */
async function held(from: number, to: number): Promise<void> {
  await db()`
    with numbers as (select n from generate_series(${from}::int, ${to}::int) n),
    accounts as (
      insert into ledger.account (user_id, name, behavior)
      select 'first', 'Account ' || n, 'investment' from numbers returning id, name
    ),
    instruments as (
      insert into market.instrument (kind, price_source, price_source_ref, name)
      select 'fund', 'yahoo', 'REF' || n, 'Fund' from numbers where n % 2 = 0 returning id, price_source_ref
    ),
    quotes as (
      insert into market.instrument_quote (instrument_id, price, currency, quoted_at, fetched_at)
      select id, 12, 'EUR', now(), now() from instruments
    ),
    closes as (
      insert into market.instrument_price (instrument_id, quoted_on, price)
      select id, current_date - ago, 11 from instruments, (values (0), (60)) days (ago)
    ),
    assets as (
      insert into investments.asset (user_id, name, instrument_id, nature, manual_price, manual_priced_on)
      select 'first', 'Asset ' || n, i.id, case when i.id is null then 'bond' end,
             case when i.id is null then 9 end, case when i.id is null then date '2026-08-01' end
      from numbers left join instruments i on i.price_source_ref = 'REF' || n
      returning id, name
    ),
    bought as (
      select a.id as account_id, h.id as asset_id from numbers
      join accounts a on a.name = 'Account ' || n join assets h on h.name = 'Asset ' || n
      union all
      select a.id, s.id from accounts a, investments.asset s where s.user_id = 'first' and s.name = 'Shared'
    )
    insert into investments.investment_operation (user_id, account_id, asset_id, type, quantity, amount, operated_on)
    select 'first', account_id, asset_id, 'buy', 2, 20, date '2026-08-02' from bought
  `
}

test('it is read in the same number of queries however many accounts and assets there are', async () => {
  await asset({ name: 'Shared', nature: 'fund' })
  await assertSameQueryCount(() => portfolio(me, {}), held)
})
