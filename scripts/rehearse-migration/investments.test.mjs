import assert from 'node:assert/strict'
import { test } from 'node:test'
import { investmentsReader, NOTHING_HELD } from './investments.mjs'

const CONTEXT = { userId: 'user-1', today: '2026-03-10' }
const asked = (first, last) => ({ from: first, to: last })

const point = (day, value) => ({ day, value, contributions: 1000, performance: value - 1000 })

/** A share and an unlisted asset on one account, as the service of `packages/core` gives them. */
const service = (said = {}) => ({
  refreshQuotes: () => assert.fail('a rehearsal asks no source'),
  portfolio: async () => [
    {
      account: { id: 'pea', name: 'PEA' },
      cash: '-20.10',
      positions: [
        {
          assetId: 'share',
          assetName: 'Air Liquide',
          quantity: '123456789012.12345678',
          averageCost: '10.00000000',
          costBasis: '100.00',
          price: '11.5',
          pricedAt: new Date('2026-03-02T16:30:00Z'),
          manualPrice: false,
          value: '115.00',
          gain: '15.00',
          nature: 'equity',
        },
        {
          assetId: 'unlisted',
          assetName: 'SCPI',
          quantity: '2.00000000',
          averageCost: '200.00000000',
          costBasis: '400.00',
          price: null,
          pricedAt: null,
          manualPrice: false,
          value: null,
          gain: null,
          nature: 'real_estate',
        },
      ],
      masses: [
        { nature: 'equity', positions: [], value: '115.00', costBasis: '100.00', gain: '15.00', unpriced: 0 },
        { nature: 'real_estate', positions: [], value: '0.00', costBasis: '400.00', gain: null, unpriced: 1 },
      ],
      costBasis: '500.00',
      value: '94.90',
      netContributions: '94.90',
      totalReturn: '-0.00',
      unpriced: 1,
    },
  ],
  listOperations: async () => [
    {
      id: 'o2',
      userId: 'user-1',
      accountId: 'pea',
      assetId: null,
      type: 'fee',
      quantity: null,
      amount: '1.99',
      currency: 'EUR',
      operatedOn: '2026-03-02',
      note: "Frais d'ordre",
      movementId: null,
    },
    {
      id: 'o1',
      userId: 'user-1',
      accountId: 'pea',
      assetId: 'share',
      type: 'buy',
      quantity: '10.00000000',
      amount: '100.00',
      currency: 'EUR',
      operatedOn: '2026-03-01',
      note: null,
      movementId: 'm1',
    },
  ],
  // Another order than the one of each account: this one is its own.
  holdingsByNature: ([{ account, positions, masses }]) =>
    masses.toReversed().map((mass) => ({
      ...mass,
      positions: positions
        .filter(({ nature }) => nature === mass.nature)
        .map((position) => ({ ...position, accountId: account.id })),
    })),
  holdingsValue: async () => ({ value: 115.1 + 0.2, unpriced: 1 }),
  listAssets: async () => [
    {
      id: 'share',
      name: 'Air Liquide',
      instrument: {
        id: 'i1',
        priceSource: 'euronext',
        priceSourceRef: 'FR0000120073-XPAR',
        name: 'AIR LIQUIDE',
        isin: 'FR0000120073',
      },
      nature: 'equity',
      manualPrice: null,
      manualPricedOn: null,
    },
    {
      id: 'followed',
      name: 'SCPI suivie',
      instrument: null,
      nature: 'real_estate',
      manualPrice: '200.5',
      manualPricedOn: '2026-01-31',
    },
    {
      id: 'unknown',
      name: 'Inconnu',
      instrument: null,
      nature: 'other',
      manualPrice: null,
      manualPricedOn: null,
    },
  ],
  assetPrices: async () =>
    new Map([
      ['share', '11.5'],
      ['followed', '200.5'],
    ]),
  assetHistory: async (_, id) =>
    id === 'share'
      ? [
          { quotedOn: '2026-03-01', price: '11.00000000' },
          { quotedOn: '2026-03-02', price: '11.50000000' },
        ]
      : [],
  valuation: async () => [
    { day: '2026-03-01', holdings: '0.20', cash: '0.10', contributions: '1000.00' },
    { day: '2026-03-02', holdings: '115.00', cash: '-20.10', contributions: '1000.00' },
  ],
  valuationHistory: async () => ({
    step: 'day',
    start: point('2026-03-01', 0.3),
    end: point('2026-03-02', 94.9),
    high: point('2026-03-02', 94.9),
    low: point('2026-03-01', 0.3),
    milestones: [point('2026-03-01', 0.3), point('2026-03-02', 94.9)],
  }),
  ...said,
})

const read = async (said, windowOf = asked) =>
  await (await investmentsReader(async () => service(said)))(CONTEXT, windowOf)

test('what is held is read by account, by line, by operation and by day, each figure at its decimals', async () => {
  const [first, second] = ['day 0.30 1000.00 -999.70', 'day 94.90 1000.00 -905.10']
  assert.deepEqual(await read(), {
    accounts: [
      {
        id: 'pea',
        cash: '-20.10',
        value: '94.90',
        costBasis: '500.00',
        contributions: '94.90',
        performance: '0.00',
        unpriced: 1,
        masses: 'equity 115.00 100.00 15.00 0, real_estate 0.00 400.00  1',
      },
    ],
    portfolio: {
      value: '115.30',
      unpriced: 1,
      masses: 'real_estate 0.00 400.00  1, equity 115.00 100.00 15.00 0',
      order: ['compte pea, actif unlisted', 'compte pea, actif share'],
    },
    assets: [
      {
        id: 'share',
        name: 'Air Liquide',
        nature: 'equity',
        instrument: '["euronext","FR0000120073-XPAR","AIR LIQUIDE","FR0000120073"]',
        price: '11.50000000',
        manualPrice: null,
        manualPricedOn: null,
      },
      {
        id: 'followed',
        name: 'SCPI suivie',
        nature: 'real_estate',
        instrument: null,
        price: '200.50000000',
        manualPrice: '200.50000000',
        manualPricedOn: '2026-01-31',
      },
      {
        id: 'unknown',
        name: 'Inconnu',
        nature: 'other',
        instrument: null,
        price: null,
        manualPrice: null,
        manualPricedOn: null,
      },
    ],
    lines: [
      {
        accountId: 'pea',
        assetId: 'share',
        name: 'Air Liquide',
        quantity: '123456789012.12345678',
        averageCost: '10.00000000',
        costBasis: '100.00',
        price: '11.50000000',
        pricedAt: '2026-03-02T16:30:00.000Z',
        byHand: false,
        value: '115.00',
        gain: '15.00',
        mass: 'equity',
      },
      {
        accountId: 'pea',
        assetId: 'unlisted',
        name: 'SCPI',
        quantity: '2.00000000',
        averageCost: '200.00000000',
        costBasis: '400.00',
        price: null,
        pricedAt: null,
        byHand: false,
        value: null,
        gain: null,
        mass: 'real_estate',
      },
    ],
    operations: [
      {
        id: 'o2',
        accountId: 'pea',
        assetId: null,
        type: 'fee',
        quantity: null,
        amount: '1.99',
        currency: 'EUR',
        operatedOn: '2026-03-02',
        note: "Frais d'ordre",
        movementId: null,
      },
      {
        id: 'o1',
        accountId: 'pea',
        assetId: 'share',
        type: 'buy',
        quantity: '10.00000000',
        amount: '100.00',
        currency: 'EUR',
        operatedOn: '2026-03-01',
        note: null,
        movementId: 'm1',
      },
    ],
    days: {
      value: { '2026-03-01': '0.30', '2026-03-02': '94.90' },
      cash: { '2026-03-01': '0.10', '2026-03-02': '-20.10' },
      contributions: { '2026-03-01': '1000.00', '2026-03-02': '1000.00' },
      start: { '2026-03-01': first },
      end: { '2026-03-02': second },
      high: { '2026-03-02': second },
      low: { '2026-03-01': first },
      milestones: { '2026-03-01': first, '2026-03-02': second },
    },
    prices: {
      share: { '2026-03-01': '11.00000000', '2026-03-02': '11.50000000' },
      followed: {},
      unknown: {},
    },
  })
})

test('a debt keeps its sign, a nothing that floating-point numbers leave loses it', async () => {
  const [account] = await service().portfolio()
  for (const [said, kept] of [
    ['-0.00', '0.00'],
    ['-0.01', '-0.01'],
    ['-10.00', '-10.00'],
  ]) {
    const { accounts } = await read({ portfolio: async () => [{ ...account, totalReturn: said }] })
    assert.equal(accounts[0].performance, kept)
  }
})

test('the days read go from the first operation to the last, within what the rehearsal allows', async () => {
  const seen = []
  const noting = (name, result) => async (userId, from, to) => {
    seen.push([name, userId, from, to])
    return result
  }
  const given = { valuation: noting('days', []), valuationHistory: noting('milestones', null) }
  await read(given, (first, last) => {
    assert.deepEqual([first, last], ['2026-03-01', '2026-03-02'])
    return { from: '2026-02-01', to: '2026-04-01' }
  })
  assert.deepEqual(seen, [
    ['days', 'user-1', '2026-02-01', '2026-04-01'],
    ['milestones', 'user-1', '2026-02-01', '2026-04-01'],
  ])
})

test('someone who never bought anything has no day to read', async () => {
  const empty = {
    portfolio: async () => [],
    listOperations: async () => [],
    holdingsByNature: () => [],
    holdingsValue: async () => ({ value: 0, unpriced: 0 }),
    listAssets: async () => [],
    assetPrices: async () => new Map(),
    valuation: () => assert.fail('there is no day to value'),
  }
  assert.deepEqual(await read(empty), NOTHING_HELD)
})
