import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, beforeEach, type TestContext, test } from 'node:test'
import {
  contextFor,
  createAccount,
  declareAsset as declare,
  recordOperations,
  setAssetPrice,
} from '@abacus/application'
import { db } from '@abacus/core/db'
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

/** An asset of this person, as another call would have left it. */
async function declareAsset(userId: string, said: Parameters<typeof declare>[1]) {
  return (await declare(await contextFor(userId), said)).asset
}

async function setManualPrice(userId: string, id: string, price: string, on: string) {
  await setAssetPrice(await contextFor(userId), { id, price, on })
}

test('manage_assets history: the price of an asset day by day, as decimals with their currency', async () => {
  const userId = await seedUser()
  const asset = await declareAsset(userId, { name: 'SCPI Rivage', nature: 'real_estate' })
  await setManualPrice(userId, asset.id, '200', '2026-01-31')
  await setManualPrice(userId, asset.id, '210.5', '2026-06-30')
  const reply = await call(userId, 'manage_assets', { action: 'history', name: 'SCPI Rivage' })
  assert.equal(reply.isError, false, reply.text)
  assert.deepEqual(reply.json(), {
    asset: 'SCPI Rivage',
    currency: 'EUR',
    days: [
      { day: '2026-01-31', price: '200.00' },
      { day: '2026-06-30', price: '210.50' },
    ],
  })
})

test('manage_assets history keeps the decimals a price carries beyond the cent', async () => {
  const userId = await seedUser()
  const asset = await declareAsset(userId, { name: 'Parts', nature: 'other' })
  await setManualPrice(userId, asset.id, '0.12345678', '2026-02-01')
  const { days } = (await call(userId, 'manage_assets', { action: 'history', name: 'Parts' })).json() as {
    days: { price: string }[]
  }
  assert.deepEqual(
    days.map((d) => d.price),
    ['0.12345678'],
  )
})

test('manage_assets history needs an asset the user holds or follows', async () => {
  const userId = await seedUser()
  assert.equal((await call(userId, 'manage_assets', { action: 'history' })).isError, true)
  assert.equal((await call(userId, 'manage_assets', { action: 'history', name: 'Inconnu' })).isError, true)
})

test('manage_assets history answers the window it is given', async () => {
  const userId = await seedUser()
  const asset = await declareAsset(userId, { name: 'SCPI Rivage', nature: 'real_estate' })
  await setManualPrice(userId, asset.id, '190', '2025-12-31')
  await setManualPrice(userId, asset.id, '200', '2026-01-31')
  await setManualPrice(userId, asset.id, '210.5', '2026-06-30')
  const reply = await call(userId, 'manage_assets', {
    action: 'history',
    name: 'SCPI Rivage',
    from: '2026-01-01',
    to: '2026-03-31',
  })
  assert.equal(reply.isError, false, reply.text)
  assert.deepEqual((reply.json() as { days: unknown[] }).days, [{ day: '2026-01-31', price: '200.00' }])
})

test('manage_assets history, without a window, answers the 366 days that end on the latest price', async () => {
  const userId = await seedUser()
  const asset = await declareAsset(userId, { name: 'SCPI Rivage', nature: 'real_estate' })
  await setManualPrice(userId, asset.id, '180', '2025-06-29')
  await setManualPrice(userId, asset.id, '190', '2025-06-30')
  await setManualPrice(userId, asset.id, '210.5', '2026-06-30')
  const { days } = (
    await call(userId, 'manage_assets', { action: 'history', name: 'SCPI Rivage' })
  ).json() as {
    days: { day: string }[]
  }
  assert.deepEqual(
    days.map((d) => d.day),
    ['2025-06-30', '2026-06-30'],
  )
})

test('manage_assets history refuses a window it cannot answer in one call', async () => {
  const userId = await seedUser()
  await declareAsset(userId, { name: 'Parts', nature: 'other' })
  const history = (window: Record<string, string>) =>
    call(userId, 'manage_assets', { action: 'history', name: 'Parts', ...window })
  assert.equal((await history({ from: '2025-01-01', to: '2026-01-02' })).isError, true)
  assert.equal((await history({ from: '2026-02-01', to: '2026-01-01' })).isError, true)
  assert.equal((await history({ from: '2026-01-01' })).isError, true)
  assert.equal((await history({ from: '2025-01-01', to: '2025-12-31' })).isError, false)
})

test('manage_assets history answers a window of exactly 366 days', async () => {
  const userId = await seedUser()
  await declareAsset(userId, { name: 'Parts', nature: 'other' })
  const reply = await call(userId, 'manage_assets', {
    action: 'history',
    name: 'Parts',
    from: '2025-01-01',
    to: '2026-01-01',
  })
  assert.equal(reply.isError, false, reply.text)
})

/**
 * Points both price sources at `answers`, by path, for one test: what the
 * local market of the test run never does, such as a listing without a price.
 */
async function marketAnswering(t: TestContext, answers: Record<string, unknown>) {
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://127.0.0.1')
    response.writeHead(pathname in answers ? 200 : 404, { 'content-type': 'application/json' })
    response.end(JSON.stringify(answers[pathname] ?? {}))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const { ABACUS_MARKET_YAHOO_URL: yahoo, ABACUS_MARKET_COINGECKO_URL: coinGecko } = process.env
  Object.assign(process.env, { ABACUS_MARKET_YAHOO_URL: url, ABACUS_MARKET_COINGECKO_URL: url })
  t.after(() => {
    Object.assign(process.env, { ABACUS_MARKET_YAHOO_URL: yahoo, ABACUS_MARKET_COINGECKO_URL: coinGecko })
    server.closeAllConnections()
    server.close()
  })
}

/** An account with 6000 on it, and a fund to trade there. */
async function holder() {
  const userId = await seedUser()
  await createAccount(await contextFor(userId), {
    name: 'PEA',
    behavior: 'investment',
    openingBalance: '6000.00',
    openedOn: '2026-05-01',
  })
  await declareAsset(userId, { name: 'Fonds Monde', nature: 'fund' })
  return userId
}
const trade = { account: 'PEA', asset: 'Fonds Monde' }
const purchase = { ...trade, type: 'buy', date: '2026-06-01', quantity: 10, amount: 5000 }

test('record_investment_operations records all it is given or, one line refused, nothing at all', async () => {
  const userId = await holder()
  const sale = { ...trade, type: 'sell', date: '2026-06-10', amount: 2080 }
  const state = async () => {
    const { operations } = (await call(userId, 'list_investment_operations', {})).json()
    const { accounts } = (await call(userId, 'get_portfolio', {})).json()
    return [operations.length, accounts[0].cash]
  }
  const record = (quantity: number) =>
    call(userId, 'record_investment_operations', { operations: [purchase, { ...sale, quantity }] })
  assert.equal((await record(10.5)).isError, true)
  assert.deepEqual(await state(), [0, 6000])
  assert.equal((await record(4)).isError, false)
  assert.deepEqual(await state(), [2, 3080])
})

test('fix_investment_operation takes the price of one unit, and the total follows to the nearest cent', async () => {
  const userId = await holder()
  const recorded = await call(userId, 'record_investment_operations', {
    operations: [{ ...purchase, quantity: 2.3, amount: 50 }],
  })
  const fixed = await call(userId, 'fix_investment_operation', {
    operationId: recorded.json().operations[0].id,
    action: 'correct',
    unitPrice: 22.59,
  })
  assert.equal(fixed.isError, false, fixed.text)
  // 51.957
  assert.equal(fixed.json().amount, 51.96)
})

const batch = (userId: string, operations: object[]) =>
  call(userId, 'record_investment_operations', { operations })

test('manage_assets list says of each asset its nature, its price and where that price comes from', async () => {
  const userId = await seedUser()
  const manage = async (args: Record<string, unknown>) => {
    const reply = await call(userId, 'manage_assets', args)
    assert.equal(reply.isError, false, reply.text)
    return reply.json()
  }
  await manage({ action: 'create', name: 'Forêt' })
  await manage({ action: 'create', name: 'SCPI Rivage', nature: 'real_estate' })
  await manage({ action: 'set_price', name: 'SCPI Rivage', price: 210.5, pricedOn: '2026-06-30' })
  assert.deepEqual(await manage({ action: 'list' }), [
    { name: 'Forêt', status: 'followed', nature: 'other', pricing: 'priced by hand, no price given yet' },
    {
      name: 'SCPI Rivage',
      status: 'followed',
      nature: 'real_estate',
      price: 210.5,
      pricing: 'priced by hand: 210.50000000 on 2026-06-30',
    },
  ])
})

test('get_portfolio keeps the account asked for, its positions in the order asked for', async () => {
  const userId = await holder()
  await createAccount(await contextFor(userId), { name: 'CTO', behavior: 'investment' })
  const bond = await declareAsset(userId, { name: 'Obligation', nature: 'bond' })
  await setManualPrice(userId, bond.id, '110', '2026-06-30')
  const buy = { type: 'buy', date: '2026-06-01', account: 'CTO' }
  await batch(userId, [
    purchase,
    { ...buy, asset: 'Obligation', quantity: 3, amount: 300 },
    { ...buy, asset: 'Fonds Monde', quantity: 2, amount: 900 },
  ])
  const read = async (args: Record<string, unknown>) => {
    const reply = await call(userId, 'get_portfolio', args)
    assert.equal(reply.isError, false, reply.text)
    return reply.json()
  }
  assert.deepEqual(await read({ account: 'cto', sortBy: 'name' }), {
    positionOrder: 'name asc',
    accounts: [
      {
        account: 'CTO',
        cash: -1200,
        value: -870,
        costBasis: 1200,
        netContributions: 0,
        totalReturn: null,
        unpricedPositions: 1,
        masses: [
          { nature: 'bond', value: 330, costBasis: 300, unrealizedGain: 30, positions: 1 },
          {
            nature: 'fund',
            value: 0,
            costBasis: 900,
            unrealizedGain: null,
            positions: 1,
            unpricedPositions: 1,
          },
        ],
        positions: [
          {
            asset: 'Fonds Monde',
            nature: 'fund',
            quantity: 2,
            averageCost: 450,
            costBasis: 900,
            price: null,
            pricedAt: null,
            value: null,
            unrealizedGain: null,
          },
          {
            asset: 'Obligation',
            nature: 'bond',
            quantity: 3,
            averageCost: 100,
            costBasis: 300,
            price: 110,
            pricedAt: '2026-06-30T00:00:00.000Z',
            pricedByHand: true,
            value: 330,
            unrealizedGain: 30,
          },
        ],
      },
    ],
  })
  const all = (await read({})) as { accounts: { account: string }[] }
  assert.deepEqual(
    all.accounts.map(({ account }) => account),
    ['CTO', 'PEA'],
  )
})

test('fix_investment_operation corrects the day, the account and the note, which "none" clears', async () => {
  const userId = await holder()
  await createAccount(await contextFor(userId), { name: 'CTO', behavior: 'investment' })
  const [operation] = (await batch(userId, [{ ...purchase, note: 'premier ordre' }])).json().operations
  const shown = async (account: string) =>
    (await call(userId, 'list_investment_operations', { account })).json().operations
  const asRecorded = {
    ...{ id: operation.id, date: '2026-06-01', type: 'buy', asset: 'Fonds Monde' },
    ...{ quantity: '10.00000000', amount: 5000 },
  }
  assert.deepEqual(await shown('PEA'), [{ ...asRecorded, note: 'premier ordre' }])
  const fix = (args: Record<string, unknown>) =>
    call(userId, 'fix_investment_operation', { operationId: operation.id, action: 'correct', ...args })
  const fixed = await fix({ date: '2026-06-03', account: 'CTO', note: 'None' })
  assert.equal(fixed.isError, false, fixed.text)
  assert.deepEqual(await shown('PEA'), [])
  assert.deepEqual(await shown('CTO'), [{ ...asRecorded, date: '2026-06-03' }])
})

async function costOf(userId: string, asset: string): Promise<number> {
  const { accounts } = (await call(userId, 'get_portfolio', {})).json() as {
    accounts: { positions: { asset: string; costBasis: number }[] }[]
  }
  return accounts.flatMap((a) => a.positions).find((p) => p.asset === asset)!.costBasis
}

test('the lines of a batch dated the same day count in the order they are given', async () => {
  const userId = await holder()
  const names = ['Nord', 'Sud', 'Est', 'Ouest', 'Centre', 'Large']
  for (const name of names) await declareAsset(userId, { name })
  const on = { account: 'PEA', date: '2026-06-01' }
  const bought = await batch(
    userId,
    names.flatMap((asset) => [
      { ...on, asset, type: 'buy', quantity: 10, amount: 1000 },
      { ...on, asset, type: 'sell', quantity: 5, amount: 600 },
    ]),
  )
  assert.equal(bought.isError, false, bought.text)
  for (const asset of names) assert.equal(await costOf(userId, asset), 500, asset)

  // Ten held at 100 each: selling five and buying five at 200 is not buying, then selling.
  await batch(userId, [{ ...purchase, amount: 1000 }])
  const swapped = await batch(userId, [
    { ...trade, type: 'sell', date: '2026-06-02', quantity: 5, amount: 900 },
    { ...trade, type: 'buy', date: '2026-06-02', quantity: 5, amount: 1000 },
  ])
  assert.equal(swapped.isError, false, swapped.text)
  assert.equal(await costOf(userId, 'Fonds Monde'), 1500)
})

test('in a batch, a sale needs its purchase on an earlier date, and not on an earlier line', async () => {
  const userId = await holder()
  const sale = { ...trade, type: 'sell', quantity: 4, amount: 2080 }
  const early = await batch(userId, [purchase, { ...sale, date: '2026-05-31' }])
  assert.deepEqual([early.isError, early.text], [true, REFUSALS.oversold])
  const late = await batch(userId, [{ ...sale, date: '2026-06-10' }, purchase])
  assert.equal(late.isError, false, late.text)
})

test('an operation with neither an amount nor a unit price is told what it lacks', async () => {
  const { amount: _, ...unsaid } = purchase
  const reply = await batch(await holder(), [unsaid])
  assert.equal(reply.isError, true)
  assert.match(reply.text, /states its amount, or a unit price with its quantity/)
})

test('a batch takes 500 operations, and one of more records nothing', async () => {
  const userId = await holder()
  const fee = { account: 'PEA', type: 'fee', date: '2026-06-01', amount: 1 }
  const more = await batch(
    userId,
    Array.from({ length: 501 }, () => fee),
  )
  assert.equal(more.isError, true)
  assert.match(more.text, /^At most 500 operations per call/)
  const { operations } = (await call(userId, 'list_investment_operations', {})).json()
  assert.deepEqual(operations, [])
  const most = await batch(
    userId,
    Array.from({ length: 500 }, () => fee),
  )
  assert.equal(most.json().recorded, 500)
})

test('list_investment_operations gives every operation without a limit, and as many as a limit says', async () => {
  const userId = await holder()
  const context = await contextFor(userId)
  const { id: accountId } = await createAccount(context, { name: 'CTO', behavior: 'investment' })
  const fees = (count: number, from: number) => ({
    operations: Array.from({ length: count }, (_, i) => ({
      accountId,
      type: 'fee' as const,
      amount: String(from + i),
      operatedOn: '2026-06-01',
    })),
  })
  await recordOperations(context, fees(500, 1))
  await recordOperations(context, fees(1, 501))
  await batch(userId, [purchase])
  const list = async (args: Record<string, unknown>) => {
    const reply = await call(userId, 'list_investment_operations', { sortBy: 'amount', ...args })
    assert.equal(reply.isError, false, reply.text)
    return (reply.json() as { operations: { amount: number }[] }).operations.map(({ amount }) => amount)
  }
  const down = Array.from({ length: 501 }, (_, i) => 501 - i)
  assert.deepEqual(await list({}), [5000, ...down])
  assert.deepEqual(await list({ account: 'CTO' }), down)
  assert.deepEqual(await list({ account: 'CTO', direction: 'asc' }), down.toReversed())
  assert.deepEqual(await list({ limit: 501 }), [5000, ...down.slice(0, 500)])
  assert.deepEqual(await list({ limit: 2 }), [5000, 501])
  assert.deepEqual(await list({ limit: 1_000_000 }), [5000, ...down])
})

test('an asset is named whatever its case and the spaces around, and one of someone else is unknown', async () => {
  const userId = await holder()
  await declareAsset(await seedUser('user-2'), { name: 'Fonds Secret' })
  const named = await batch(userId, [{ ...purchase, asset: ' fonds MONDE ' }])
  assert.equal(named.isError, false, named.text)
  for (const asset of ['Fonds Secret', 'Inconnu'])
    assert.deepEqual(
      await batch(userId, [{ ...purchase, asset }]).then(({ isError, text }) => [isError, text]),
      [
        true,
        `No asset named "${asset}". Held assets: Fonds Monde. Declare it with manage_assets before recording an operation on it.`,
      ],
    )
})

/** Declares the fund of the local market, and answers what reads how the list shows its source. */
async function declared(userId: string, said: Record<string, unknown>) {
  const create = { action: 'create', name: 'Monde', source: 'yahoo', reference: 'WRLD.PA', kind: 'fund' }
  const reply = await call(userId, 'manage_assets', { ...create, ...said })
  assert.equal(reply.isError, false, reply.text)
  return async () => {
    const [asset] = (await call(userId, 'manage_assets', { action: 'list' })).json()
    return asset.pricing as { description: string; isin?: string }
  }
}

test('the official name of a listed asset comes from its source, whatever description is given', async () => {
  const userId = await seedUser()
  const shown = await declared(userId, { description: 'Un texte à moi' })
  assert.equal((await shown()).description, 'WRLD.PA')
  await call(userId, 'get_portfolio', {})
  assert.equal((await shown()).description, 'Amundi MSCI World UCITS ETF Acc')
})

test('a malformed ISIN refuses nothing and is not kept, and one already recorded is not shown', async () => {
  const userId = await seedUser()
  const shown = await declared(userId, { isin: 'pas un ISIN' })
  assert.equal('isin' in (await shown()), false)
  await db()`update instrument set isin = 'pas un ISIN'`
  assert.equal('isin' in (await shown()), false)
})

test('a well-formed ISIN is kept and shown', async () => {
  const shown = await declared(await seedUser(), { isin: 'LU1681043599' })
  assert.equal((await shown()).isin, 'LU1681043599')
})

test('set_price with an older price leaves the current one, which the answer gives', async () => {
  const userId = await seedUser()
  await declareAsset(userId, { name: 'SCPI Rivage' })
  const price = (amount: number, pricedOn: string) =>
    call(userId, 'manage_assets', { action: 'set_price', name: 'SCPI Rivage', price: amount, pricedOn })
  const latest = { name: 'SCPI Rivage', price: 210.5, on: '2026-06-30' }
  assert.deepEqual((await price(210.5, '2026-06-30')).json(), latest)
  assert.deepEqual((await price(190, '2026-01-31')).json(), latest)
  const { days } = (await call(userId, 'manage_assets', { action: 'history', name: 'SCPI Rivage' })).json()
  assert.deepEqual(days, [
    { day: '2026-01-31', price: '190.00' },
    { day: '2026-06-30', price: '210.50' },
  ])
})

test('search_instruments describes a share, a fund and a coin, each with what its source says', async () => {
  const userId = await seedUser()
  const search = async (query: string) => {
    const reply = await call(userId, 'search_instruments', { query })
    assert.equal(reply.isError, false, reply.text)
    return reply.json()
  }
  assert.deepEqual(await search('acme'), [
    {
      source: 'yahoo',
      reference: 'ACME',
      name: 'Acme Corporation',
      kind: 'equity',
      venue: 'NASDAQ',
      price: 180,
      currency: 'USD',
    },
  ])
  assert.deepEqual(await search('msci world'), [
    {
      source: 'yahoo',
      reference: 'WRLD.PA',
      name: 'Amundi MSCI World UCITS ETF Acc',
      kind: 'fund',
      issuer: 'Amundi',
      payout: 'accumulating',
      venue: 'Paris',
      otherVenues: 1,
      price: 520,
      currency: 'EUR',
    },
  ])
  assert.deepEqual(await search('bitcoin'), [
    {
      source: 'coingecko',
      reference: 'bitcoin',
      name: 'Bitcoin',
      kind: 'crypto',
      price: 60000,
      currency: 'EUR',
    },
  ])
})

test('search_instruments keeps what has no price, its currency when known, and the ISIN searched for', async (t) => {
  await marketAnswering(t, {
    '/v1/finance/search': {
      quotes: [{ symbol: 'RVG.PA', quoteType: 'ETF', longname: 'Rivage Monde Dist', exchDisp: 'Paris' }],
    },
    '/api/v3/search': { coins: [{ id: 'rivage', symbol: 'rvg', name: 'Rivage', market_cap_rank: 9 }] },
  })
  const reply = await call(await seedUser(), 'search_instruments', { query: 'FR0000000001' })
  assert.equal(reply.isError, false, reply.text)
  assert.deepEqual(reply.json(), [
    {
      source: 'yahoo',
      reference: 'RVG.PA',
      name: 'Rivage Monde Dist',
      kind: 'fund',
      isin: 'FR0000000001',
      issuer: 'Rivage',
      payout: 'distributing',
      venue: 'Paris',
      unavailable: 'priced in null, not holdable yet',
    },
    { source: 'coingecko', reference: 'rivage', name: 'Rivage', kind: 'crypto', currency: 'EUR' },
  ])
})

test('search_instruments that finds nothing says what to try instead', async () => {
  const reply = await call(await seedUser(), 'search_instruments', { query: 'zzz' })
  assert.deepEqual(
    [reply.isError, reply.text],
    [
      true,
      'Nothing found for "zzz". Try the provider and the index ("amundi msci world"), the ISIN, or the exact ticker.',
    ],
  )
})

test('list_instrument_venues gives every venue of the fund search_instruments named', async () => {
  const reply = await call(await seedUser(), 'list_instrument_venues', {
    fund: 'Amundi MSCI World UCITS ETF Acc',
  })
  assert.equal(reply.isError, false, reply.text)
  assert.deepEqual(reply.json(), [
    { reference: 'WRLD.PA', venue: 'Paris', price: 520, currency: 'EUR' },
    { reference: 'WRLD.DE', venue: 'XETRA', price: 520.5, currency: 'EUR' },
  ])
})

test('list_instrument_venues keeps a venue without a price, and a price of the smallest size', async (t) => {
  await marketAnswering(t, {
    '/v1/finance/search': {
      quotes: [
        { symbol: 'RVG.PA', quoteType: 'ETF', longname: 'Rivage Monde', exchDisp: 'Paris' },
        { symbol: 'RVG.L', quoteType: 'ETF', longname: 'Rivage Monde' },
      ],
    },
    '/v8/finance/chart/RVG.L': {
      chart: {
        result: [
          { meta: { currency: 'GBP', regularMarketPrice: 0.0000001, regularMarketTime: 1_700_000_000 } },
        ],
      },
    },
  })
  const reply = await call(await seedUser(), 'list_instrument_venues', { fund: 'Rivage Monde' })
  assert.equal(reply.isError, false, reply.text)
  assert.deepEqual(reply.json(), [
    { reference: 'RVG.PA', venue: 'Paris', unavailable: 'priced in null, not holdable yet' },
    { reference: 'RVG.L', price: 1e-7, currency: 'GBP' },
  ])
})

test('list_instrument_venues says the name has to be exact when no venue carries it', async () => {
  const userId = await seedUser()
  for (const fund of ['Amundi MSCI World', ''])
    assert.deepEqual(
      await call(userId, 'list_instrument_venues', { fund }).then(({ isError, text }) => [isError, text]),
      [
        true,
        `No venue found for "${fund}". The name has to be the exact one search_instruments returned, not a shortened version.`,
      ],
    )
})

test('a search or a fund name of more than 200 characters is refused, and one of 200 is answered', async () => {
  const userId = await seedUser()
  const answers = async (tool: string, args: Record<string, unknown>) => (await call(userId, tool, args)).text
  assert.match(await answers('search_instruments', { query: 'x'.repeat(200) }), /^Nothing found/)
  assert.match(await answers('list_instrument_venues', { fund: 'x'.repeat(200) }), /^No venue found/)
  assert.match(await answers('search_instruments', { query: 'x'.repeat(201) }), /query: Too big.*<=200/)
  assert.match(await answers('list_instrument_venues', { fund: 'x'.repeat(201) }), /fund: Too big.*<=200/)
})
