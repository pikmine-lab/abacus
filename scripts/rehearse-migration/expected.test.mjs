import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compare, isClean, report } from './compare.mjs'
import { expectedOf } from './expected.mjs'
import { NOTHING_HELD } from './investments.mjs'

const TODAY = '2026-03-10'
const USER = 'user-1'
/** `pea` and `cto` hold, `bank` does not. The assets by name: a fund, a house without a price, a token. */
const FUND = { id: 'fund', name: 'Fonds', nature: 'fund', price: '10.00000000', manualPrice: null }
const HOUSE = { id: 'house', name: 'Maison', nature: 'real_estate', price: null, manualPrice: null }
const TOKEN = { id: 'token', name: 'Token', nature: 'crypto', price: '2.00000000', manualPrice: '2.00000000' }

/** A trade by day, recorded at noon unless told. */
const trade = (id, type, quantity, amount, operatedOn, { accountId = 'pea', assetId = 'fund', at } = {}) => ({
  ...{ id, accountId, assetId, type, quantity: `${quantity}.00000000`, amount, currency: 'EUR', operatedOn },
  ...{ note: null, movementId: null, at: at ?? `${operatedOn} 12:00:00.000000` },
})

const line = (figures, { accountId = 'pea', asset = FUND } = {}) => {
  const [quantity, averageCost, costBasis, value, gain] = figures
  return {
    ...{ accountId, assetId: asset.id, name: asset.name, quantity, averageCost, costBasis },
    ...{ price: asset.price, pricedAt: asset.price && '2026-03-09T16:30:00.000Z', value, gain },
    ...{ byHand: asset.manualPrice !== null, mass: asset.nature },
  }
}
const whole = ({ accountId: _, ...asset }) => asset

const account = (id, figures) => {
  const [cash, value, costBasis, contributions, performance, unpriced, masses] = figures
  return { id, cash, value, costBasis, contributions, performance, unpriced, masses }
}
const EMPTY = ['0.00', '0.00', '0.00', '0.00', '0.00', 0, '']

/** What the version before read, where anything not said is nothing, and the facts beside it. */
function read({ operations = [], movements = [], assets = [FUND], ...said }) {
  const lines = said.lines ?? []
  const held = {
    ...NOTHING_HELD,
    accounts: [account('cto', EMPTY), account('pea', EMPTY)],
    wholes: lines.map(whole),
    portfolio: { value: '0.00', unpriced: 0, masses: '', order: [] },
    until: '2026-04-30',
    ...said,
    assets: assets.map((asset) => ({ instrument: null, manualPricedOn: null, held: true, ...asset })),
    operations: operations.map(({ at: _, ...operation }) => operation),
  }
  const facts = {
    recordedAt: Object.fromEntries(operations.map(({ id, at }) => [id, at])),
    pricedAt: Object.fromEntries(assets.map(({ id, price }) => [id, price && '2026-03-09T16:30:00.000Z'])),
    movements,
  }
  return { person: { userId: USER, today: TODAY, held }, facts }
}
const expected = (said, options) => {
  const { person, facts } = read(said)
  return expectedOf(person, facts, options)
}

test('what nothing counts otherwise is expected as it was read', () => {
  const said = {
    operations: [trade('a', 'buy', 4, '20.00', '2026-03-01'), trade('b', 'sell', 2, '30.00', '2026-03-02')],
    lines: [line(['2.00000000', '5.00000000', '10.00', '20.00', '10.00'])],
    accounts: [account('pea', ['5.00', '25.00', '10.00', '1.00', '24.00', 0, 'fund 20.00 10.00 10.00 0'])],
    portfolio: {
      value: '20.00',
      unpriced: 0,
      masses: 'fund 20.00 10.00 10.00 0',
      order: ['compte pea, actif fund'],
    },
  }
  const { held, told, uncovered } = expected(said)
  assert.deepEqual(held, read(said).person.held)
  assert.deepEqual([...Object.values(told).flat(), ...uncovered], [])
})

/** Bought and sold in one batch: the identifiers put the sale first, which then sold nothing and left the whole cost. */
const batch = (at = {}) => [
  trade('b', 'buy', 10, '1000.00', '2026-03-02', { at: '2026-03-02 09:00:00.000000', ...at }),
  trade('a', 'sell', 5, '600.00', '2026-03-02', { at: '2026-03-02 09:00:00.000000' }),
]
const WHOLE_COST = {
  lines: [line(['5.00000000', '200.00000000', '1000.00', '50.00', '-950.00'])],
  accounts: [
    account('pea', ['-400.00', '-350.00', '1000.00', '0.00', '-350.00', 0, 'fund 50.00 1000.00 -950.00 0']),
  ],
  portfolio: {
    ...{ value: '50.00', unpriced: 0, masses: 'fund 50.00 1000.00 -950.00 0' },
    order: ['compte pea, actif fund'],
  },
}

test('a purchase recorded with the sale it covers comes first, up to the cost of the account and of the masses', () => {
  const { held, told } = expected({ operations: batch(), ...WHOLE_COST })
  assert.deepEqual(held.lines, [line(['5.00000000', '100.00000000', '500.00', '50.00', '-450.00'])])
  assert.deepEqual(held.wholes, held.lines.map(whole))
  assert.deepEqual(held.accounts, [
    account('pea', ['-400.00', '-350.00', '500.00', '0.00', '-350.00', 0, 'fund 50.00 500.00 -450.00 0']),
  ])
  assert.equal(held.portfolio.masses, 'fund 50.00 500.00 -450.00 0')
  assert.deepEqual(told.lines, [['turned', 'compte pea, actif fund, le 2026-03-02']])
  assert.deepEqual([...told.wholes, ...told.accounts, ...told.days], [])
})

test('a sale recorded a microsecond before its purchase keeps its place, and its cost', () => {
  const operations = batch({ at: '2026-03-02 09:00:00.000001' })
  const { held, told } = expected({ operations, ...WHOLE_COST })
  assert.deepEqual(held.lines, WHOLE_COST.lines)
  assert.deepEqual(told.lines, [])
})

test('a purchase and a sale recorded together in a possible order, or that none makes possible, are listed and stay', () => {
  const first = trade('0', 'buy', 10, '1000.00', '2026-03-01')
  // Ten held at 100: the sale of five goes first, and the purchase adds ten at 100.
  const possible = {
    operations: [first, ...batch()],
    lines: [line(['15.00000000', '100.00000000', '1500.00', '150.00', '-1350.00'])],
  }
  const impossible = {
    operations: [
      trade('a', 'buy', 2, '20.00', '2026-03-02'),
      trade('b', 'sell', 5, '60.00', '2026-03-02'),
      trade('c', 'buy', 4, '40.00', '2026-03-03'),
    ],
    lines: [line(['1.00000000', '40.00000000', '40.00', '10.00', '-30.00'])],
  }
  for (const said of [possible, impossible]) {
    const { held, told } = expected(said)
    assert.deepEqual(held.lines, said.lines)
    assert.deepEqual(told.lines, [['together', 'compte pea, actif fund, le 2026-03-02']])
  }
})

test('two trades of one day go in the order they were recorded, whatever their identifiers', () => {
  const day = '2026-03-02'
  const operations = [
    trade('z', 'buy', 10, '100.00', day, { at: `${day} 09:00:00.000000` }),
    trade('a', 'sell', 5, '60.00', day, { at: `${day} 10:00:00.000000` }),
    trade('b', 'buy', 5, '100.00', day, { at: `${day} 11:00:00.000000` }),
    // To come: without it there would be nothing to work out.
    trade('c', 'buy', 1, '15.00', '2026-03-11'),
  ]
  const lines = [line(['11.00000000', '15.00000000', '165.00', '110.00', '-55.00'])]
  const { held, told } = expected({ operations, lines })
  assert.deepEqual(held.lines, [line(['10.00000000', '15.00000000', '150.00', '100.00', '-50.00'])])
  assert.deepEqual(told.lines, [['toCome', 'opération c']])
})

test('what is bought again once all was sold starts from its own cost', () => {
  const operations = [
    trade('1', 'buy', 2, '50.00', '2026-03-01'),
    trade('2', 'sell', 2, '60.00', '2026-03-02'),
    trade('3', 'buy', 2, '16.00', '2026-03-03'),
    trade('4', 'buy', 2, '24.00', '2026-03-11'),
  ]
  const lines = [line(['4.00000000', '10.00000000', '40.00', '40.00', '0.00'])]
  const { held } = expected({ operations, lines })
  assert.deepEqual(held.lines, [line(['2.00000000', '8.00000000', '16.00', '20.00', '4.00'])])
})

test('a line that only a purchase to come covers is not held today', () => {
  const operations = [
    trade('1', 'buy', 1, '10.00', '2026-03-01'),
    trade('2', 'sell', 3, '30.00', '2026-03-02'),
    trade('3', 'buy', 5, '50.00', '2026-03-11'),
  ]
  const lines = [line(['3.00000000', '16.66666667', '50.00', '30.00', '-20.00'])]
  const { held, told } = expected({ operations, lines })
  assert.deepEqual([held.lines, held.wholes], [[], []])
  assert.deepEqual(told.lines, [['toCome', 'opération 3']])
})

test('what the version before read, and no operation gives, is expected as it was', () => {
  const two = [line(['2.00000000', '5.00000000', '10.00', '20.00', '10.00'])]
  const lost = trade('1', 'buy', 2, '10.00', '2026-03-01')
  const sold = trade('2', 'sell', 2, '30.00', '2026-03-02')
  const toCome = trade('3', 'buy', 2, '10.00', '2026-03-11')
  // All sold, or no operation at all, and yet a line; a purchase, and no line; a purchase to come, and no line.
  for (const [operations, lines] of [
    [[lost, sold], two],
    [[], two],
    [[lost], []],
    [[toCome], []],
  ]) {
    const { held, told } = expected({ operations, lines })
    assert.deepEqual([held.lines, held.wholes], [lines, lines.map(whole)])
    assert.deepEqual([...told.lines, ...told.wholes, ...told.accounts], [])
  }
})

test('what has no price comes after what has one, in the order of the names', () => {
  const LAND = { ...HOUSE, id: 'land', name: 'Terrain' }
  const held = (asset) => line(['1.00000000', '9.00000000', '9.00', null, null], { asset })
  const operations = [
    trade('1', 'buy', 1, '9.00', '2026-03-01', { assetId: 'house' }),
    trade('2', 'buy', 1, '9.00', '2026-03-01', { assetId: 'land' }),
    // The one that has a price is only held once what is to come no longer counts.
    trade('3', 'buy', 1, '9.00', '2026-03-01', { assetId: 'token' }),
    trade('4', 'sell', 1, '9.00', '2026-03-11', { assetId: 'token' }),
  ]
  const lines = [held(HOUSE), held(LAND)]
  const { held: found } = expected({ assets: [HOUSE, LAND, TOKEN], operations, lines })
  const token = line(['1.00000000', '9.00000000', '9.00', '2.00', '-7.00'], { asset: TOKEN })
  assert.deepEqual(found.lines, [token, ...lines])
  assert.deepEqual(found.wholes, [token, ...lines].map(whole))
})

test('totals and masses that do not follow from the lines are expected as they were', () => {
  const operations = [trade('1', 'buy', 1, '8.00', '2026-03-01'), trade('2', 'buy', 4, '40.00', '2026-03-11')]
  const lines = [line(['5.00000000', '9.60000000', '48.00', '50.00', '2.00'])]
  const odd = {
    accounts: [account('pea', ['0.00', '51.00', '48.00', '0.00', '51.00', 0, 'fund 50.00 48.00 2.00 0'])],
    portfolio: { value: '50.00', unpriced: 0, masses: 'fund 51.00 48.00 2.00 0', order: ['compte pea'] },
  }
  const { held } = expected({ operations, lines, ...odd })
  assert.deepEqual(held.lines, [line(['1.00000000', '8.00000000', '8.00', '10.00', '2.00'])])
  assert.deepEqual(held.accounts, odd.accounts)
  const { masses, order } = odd.portfolio
  assert.deepEqual(held.portfolio, { value: '10.00', unpriced: 0, masses, order })
})

test('a trade to come leaves the line, which goes, comes or changes, and every order that follows', () => {
  const token = { assetId: 'token' }
  const said = {
    assets: [FUND, HOUSE, TOKEN],
    operations: [
      trade('1', 'buy', 1, '8.00', '2026-03-01'),
      trade('2', 'buy', 4, '40.00', '2026-03-11'),
      // All of it sold tomorrow.
      trade('3', 'buy', 6, '6.00', '2026-03-10', token),
      trade('4', 'sell', 6, '9.00', '2026-03-11', token),
      trade('5', 'buy', 1, '100.00', '2027-01-01', { assetId: 'house' }),
    ],
    lines: [
      line(['5.00000000', '9.60000000', '48.00', '50.00', '2.00']),
      line(['1.00000000', '100.00000000', '100.00', null, null], { asset: HOUSE }),
    ],
    accounts: [
      account('pea', [
        ...['0.00', '50.00', '148.00', '0.00', null, 1],
        'fund 50.00 48.00 2.00 0, real_estate 0.00 100.00  1',
      ]),
    ],
    portfolio: {
      ...{ value: '50.00', unpriced: 1, masses: 'fund 50.00 48.00 2.00 0, real_estate 0.00 100.00  1' },
      order: ['compte pea, actif fund', 'compte pea, actif house'],
    },
  }
  const { held, told } = expected(said)
  const lines = [
    line(['6.00000000', '1.00000000', '6.00', '12.00', '6.00'], { asset: TOKEN }),
    line(['1.00000000', '8.00000000', '8.00', '10.00', '2.00']),
  ]
  assert.deepEqual(held.lines, lines)
  assert.deepEqual(held.wholes, lines.map(whole))
  const masses = 'crypto 12.00 6.00 6.00 0, fund 10.00 8.00 2.00 0'
  assert.deepEqual(held.accounts, [account('pea', ['0.00', '22.00', '14.00', '0.00', '22.00', 0, masses])])
  assert.deepEqual(held.portfolio, {
    ...{ value: '22.00', unpriced: 0, masses },
    order: ['compte pea, actif token', 'compte pea, actif fund'],
  })
  assert.deepEqual(
    held.assets.map(({ id, held }) => [id, held]),
    [
      ['fund', true],
      ['house', false],
      ['token', true],
    ],
  )
  assert.deepEqual(told.lines, [
    ['toCome', 'opération 2'],
    ['toCome', 'opération 4'],
    ['toCome', 'opération 5'],
  ])
  assert.deepEqual([...told.wholes, ...told.accounts], [])
})

test('a cost that falls on half a cent goes up, and one that only comes near stays', () => {
  // Six for 3 cents, one sold: 2.5 cents left. The former division landed just under.
  const operations = [trade('1', 'buy', 6, '0.03', '2026-03-01'), trade('2', 'sell', 1, '1.00', '2026-03-02')]
  const five = (cost, gain) => [line(['5.00000000', '0.00500000', cost, '50.00', gain])]
  const { held, told } = expected({ operations, lines: five('0.02', '49.97') })
  assert.deepEqual(held.lines, five('0.03', '49.98'))
  assert.deepEqual(told.lines, [['halfway', 'compte pea, actif fund']])
  for (const lines of [five('0.01', '49.98'), five('0.04', '49.98'), five('0.03', '49.96')])
    assert.deepEqual(expected({ operations, lines }).held.lines, lines, 'a cent further is no half')

  // A value comes from no division: it falls on half a cent, and a cent less is none of it.
  const worth = [{ ...trade('1', 'buy', 1, '1.00', '2026-03-01'), quantity: '0.33350000' }]
  const third = [line(['0.33350000', '2.99850075', '1.00', '3.33', '2.33'])]
  const short = expected({ operations: worth, lines: third })
  assert.deepEqual([short.held.lines, short.told.lines], [third, []])

  // Seven for 3 cents, one sold: 2.571 cents.
  const near = [trade('1', 'buy', 7, '0.03', '2026-03-01'), trade('2', 'sell', 1, '1.00', '2026-03-02')]
  const six = [line(['6.00000000', '0.00428571', '0.02', '60.00', '59.97'])]
  const kept = expected({ operations: near, lines: six })
  assert.deepEqual(kept.held.lines, six)
  assert.deepEqual(kept.told.lines, [])
})

test('an average cost that falls on half of its eighth decimal goes up', () => {
  // 0.03 over 6, two thirds kept: 0.02 over 4, sixty-four times smaller units make the half.
  const fine = { quantity: '640000.00000000' }
  const operations = [{ ...trade('1', 'buy', 1, '0.01', '2026-03-01'), ...fine }]
  // 0.01 / 640000 is 1.5625 of its eighth decimal: not a half, and not moved.
  const lines = [line(['640000.00000000', '0.00000002', '0.01', '6400000.00', '6399999.99'])]
  assert.deepEqual(expected({ operations, lines }).held.lines, lines)

  const half = [{ ...trade('1', 'buy', 1, '0.01', '2026-03-01'), quantity: '400000.00000000' }]
  const said = (average) => [line(['400000.00000000', average, '0.01', '4000000.00', '3999999.99'])]
  const { held, told } = expected({ operations: half, lines: said('0.00000002') })
  assert.deepEqual(held.lines, said('0.00000003'))
  assert.deepEqual(told.lines, [['halfway', 'compte pea, actif fund']])
})

/** The fund on two accounts, each bought at its own cost, where one sold half of what it had. */
const TWO = {
  operations: [
    trade('1', 'buy', 2, '2.00', '2026-03-01'),
    trade('2', 'buy', 2, '6.00', '2026-03-02', { accountId: 'cto' }),
    trade('3', 'sell', 1, '9.00', '2026-03-03'),
  ],
  lines: [
    line(['2.00000000', '3.00000000', '6.00', '20.00', '14.00'], { accountId: 'cto' }),
    line(['1.00000000', '1.00000000', '1.00', '10.00', '9.00']),
  ],
}

test('an asset on two accounts is the sum of its lines: its cost no longer mixes them', () => {
  // As if on one account: four for 8, one sold, so 6 for the three that are left.
  const mixed = whole(line(['3.00000000', '2.00000000', '6.00', '30.00', '24.00']))
  const said = { ...TWO, wholes: [mixed], portfolio: { value: '30.00', unpriced: 0, masses: '', order: [] } }
  const { held, told } = expected(said)
  assert.deepEqual(held.lines, TWO.lines)
  assert.deepEqual(held.wholes, [whole(line(['3.00000000', '2.33333333', '7.00', '30.00', '23.00']))])
  assert.equal(held.portfolio.value, '30.00')
  assert.deepEqual(told.wholes, [['sharedCost', 'actif fund']])
  assert.deepEqual([...told.lines, ...told.accounts], [])
  // Anything else is not what the former calculation gave.
  const wrong = whole(line(['3.00000000', '2.00000000', '6.01', '30.00', '24.00']))
  const kept = expected({ ...said, wholes: [wrong] })
  assert.deepEqual([kept.held.wholes, kept.told.wholes], [[wrong], []])
})

test('an asset on two accounts that an operation to come changes is told by that operation alone', () => {
  // Bought at the same cost on both: taken together or apart, they come to the same.
  const operations = [
    trade('1', 'buy', 2, '2.00', '2026-03-01'),
    trade('2', 'buy', 2, '2.00', '2026-03-02', { accountId: 'cto' }),
    trade('3', 'buy', 1, '9.00', '2026-03-11'),
  ]
  const lines = [
    line(['2.00000000', '1.00000000', '2.00', '20.00', '18.00'], { accountId: 'cto' }),
    line(['3.00000000', '3.66666667', '11.00', '30.00', '19.00']),
  ]
  const wholes = [whole(line(['5.00000000', '2.60000000', '13.00', '50.00', '37.00']))]
  const { held, told } = expected({ operations, lines, wholes })
  assert.deepEqual(held.wholes, [whole(line(['4.00000000', '1.00000000', '4.00', '40.00', '36.00']))])
  assert.deepEqual(told.lines, [['toCome', 'opération 3']])
  assert.deepEqual([...told.wholes, ...told.accounts], [])
})

/** The same quantity of the fund on two accounts, worth 3.335 on each. */
const THIRDS = (() => {
  const bought = (id, accountId) => ({
    ...trade(id, 'buy', 1, '1.00', '2026-03-09', { accountId }),
    quantity: '0.33350000',
  })
  const figures = ['0.33350000', '2.99850075', '1.00', '3.34', '2.34']
  return {
    operations: [bought('1', 'cto'), bought('2', 'pea')],
    lines: [line(figures, { accountId: 'cto' }), line(figures)],
    wholes: [whole(line(['0.66700000', '2.99850075', '2.00', '6.67', '4.67']))],
    portfolio: { value: '6.67', unpriced: 0, masses: '', order: [] },
    until: '2026-03-10',
    days: {
      value: { '2026-03-08': '0.00', '2026-03-09': '6.67', '2026-03-10': '6.67' },
      cash: { '2026-03-08': '0.00', '2026-03-09': '0.00', '2026-03-10': '0.00' },
      contributions: { '2026-03-08': '0.00', '2026-03-09': '0.00', '2026-03-10': '0.00' },
      start: { '2026-03-08': 'day 0.00 0.00 0.00' },
      end: { '2026-03-10': 'day 6.67 0.00 6.67' },
      high: { '2026-03-09': 'day 6.67 0.00 6.67' },
      low: { '2026-03-08': 'day 0.00 0.00 0.00' },
      milestones: {
        '2026-03-08': 'day 0.00 0.00 0.00',
        '2026-03-09': 'day 6.67 0.00 6.67',
        '2026-03-10': 'day 6.67 0.00 6.67',
      },
    },
    prices: { fund: { '2026-03-09': '10.00000000' } },
  }
})()

test('the worth of an asset on two accounts is rounded on each, in the whole and on each day', () => {
  const { held, told } = expected(THIRDS)
  assert.equal(held.portfolio.value, '6.68')
  assert.equal(held.wholes[0].value, '6.68')
  assert.deepEqual(held.days, {
    value: { '2026-03-08': '0.00', '2026-03-09': '6.68', '2026-03-10': '6.68' },
    cash: THIRDS.days.cash,
    contributions: THIRDS.days.contributions,
    start: { '2026-03-08': 'day 0.00 0.00 0.00' },
    end: { '2026-03-10': 'day 6.68 0.00 6.68' },
    high: { '2026-03-09': 'day 6.68 0.00 6.68' },
    low: { '2026-03-08': 'day 0.00 0.00 0.00' },
    milestones: {
      '2026-03-08': 'day 0.00 0.00 0.00',
      '2026-03-09': 'day 6.68 0.00 6.68',
      '2026-03-10': 'day 6.68 0.00 6.68',
    },
  })
  assert.deepEqual(told.accounts, [['shared', 'actif fund']])
  assert.deepEqual(told.days, [['shared', 'actif fund, 2 jours à partir du 2026-03-09']])
  const asked = expected(THIRDS, { amounts: true })
  assert.deepEqual(asked.told.accounts, [['shared', 'actif fund : +0.01 €']])
  assert.deepEqual(asked.told.days, [['shared', 'actif fund, 2 jours à partir du 2026-03-09 : +0.01 €']])
  assert.deepEqual(asked.held, held)
})

/** What these figures make of a portfolio that holds nothing but them, on each of its days. */
const worthOn = (value) => {
  const nothing = Object.fromEntries(Object.keys(value).map((day) => [day, '0.00']))
  return { until: Object.keys(value).at(-1), days: { value, cash: nothing, contributions: nothing } }
}

test('each day is worth the price of that day, and a price typed without its day is that of all of them', () => {
  const third = { quantity: '0.33350000' }
  const on = (accountId) => ({ ...trade(accountId, 'buy', 1, '1.00', '2026-03-08', { accountId }), ...third })
  const operations = [on('cto'), on('pea')]
  // 3.335 on each from March 9th; 3.00 before, which needs no rounding.
  const priced = worthOn({ '2026-03-08': '6.00', '2026-03-09': '6.67', '2026-03-10': '6.67' })
  const prices = { fund: { '2026-03-07': '8.99550225', '2026-03-09': '10.00000000' } }
  const { held, told } = expected({ operations, prices, ...priced })
  assert.deepEqual(held.days.value, { '2026-03-08': '6.00', '2026-03-09': '6.68', '2026-03-10': '6.68' })
  assert.deepEqual(told.days, [['shared', 'actif fund, 2 jours à partir du 2026-03-09']])

  const typed = expected({
    ...{ operations, assets: [{ ...FUND, manualPrice: '10.00000000' }] },
    ...worthOn({ '2026-03-08': '6.67' }),
  })
  assert.deepEqual(typed.held.days.value, { '2026-03-08': '6.68' })
  // Without any price, nothing is worth anything and nothing moves.
  const none = expected({ operations, ...worthOn({ '2026-03-08': '0.00' }) })
  assert.deepEqual([none.held.days.value, none.told.days], [{ '2026-03-08': '0.00' }, []])
})

test('an asset is on several accounts only once it was traded on them within the days compared', () => {
  // Half a cent of each: rounded together they make one, and apart two.
  const half = { quantity: '0.00050000' }
  const buy = (id, assetId, accountId, day) => ({
    ...trade(id, 'buy', 1, '1.00', day, { assetId, accountId }),
    ...half,
  })
  const said = {
    assets: [FUND, { ...TOKEN, price: '10.00000000', manualPrice: '10.00000000' }],
    prices: { fund: { '2026-03-01': '10.00000000' } },
    ...worthOn({ '2026-03-09': '0.01' }),
  }
  const alone = [
    buy('1', 'fund', 'pea', '2026-03-09'),
    buy('2', 'token', 'pea', '2026-03-09'),
    buy('3', 'fund', 'cto', '2026-03-10'),
  ]
  const { held } = expected({ ...said, operations: alone })
  assert.deepEqual(held.days.value, { '2026-03-09': '0.01' })
  const both = alone.with(2, buy('3', 'fund', 'cto', '2026-03-09'))
  const shared = expected({ ...said, operations: both, ...worthOn({ '2026-03-09': '0.02' }) })
  assert.deepEqual(shared.held.days.value, { '2026-03-09': '0.03' })
  // A quarter of a cent on each account, beside half of one: a cent together, and one still apart.
  const quarters = both.map((each, n) => (n === 1 ? each : { ...each, quantity: '0.00025000' }))
  assert.deepEqual(expected({ ...said, operations: quarters }).held.days.value, { '2026-03-09': '0.01' })
})

/** Five sold on one account before they were bought there, while the other held seven. */
const borrowing = (bought) => {
  const operations = [
    trade('1', 'buy', 7, '7.00', '2026-03-06', { accountId: 'cto' }),
    trade('2', 'sell', 5, '5.00', '2026-03-07'),
    ...(bought ? [trade('3', 'buy', 5, '5.00', bought)] : []),
  ]
  // The former count took the five from the other account until they were bought.
  const short = ['2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10'].filter((day) => !(day >= bought))
  const value = { '2026-03-06': '70.00' }
  for (const day of ['2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10'])
    value[day] = short.includes(day) ? '20.00' : '70.00'
  const nothing = Object.fromEntries(Object.keys(value).map((day) => [day, '0.00']))
  const seven = line(['7.00000000', '1.00000000', '7.00', '70.00', '63.00'], { accountId: 'cto' })
  const left = line(['2.00000000', '1.00000000', '2.00', '20.00', '18.00'])
  return {
    ...{ operations, lines: [seven], until: '2026-03-10', prices: { fund: { '2026-03-01': '10.00000000' } } },
    // Two left of seven for 7, or five more for 5.
    wholes: [whole(bought ? { ...seven } : left)],
    portfolio: { value: bought ? '70.00' : '20.00', unpriced: 0, masses: '', order: [] },
    days: { value, cash: nothing, contributions: nothing },
  }
}

test('what an account sold ahead of its purchase is no longer taken from the other: told with its days', () => {
  const { held, told, uncovered } = expected(borrowing('2026-03-09'), { amounts: true })
  const all = ['2026-03-06', '2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10']
  assert.deepEqual(held.days.value, Object.fromEntries(all.map((day) => [day, '70.00'])))
  assert.deepEqual(told.days, [
    ['borrowed', 'compte pea, actif fund, 2 jours à partir du 2026-03-07 : +50.00 €'],
  ])
  assert.deepEqual(told.accounts, [])
  assert.deepEqual(uncovered, [])
  const { told: quiet } = expected(borrowing('2026-03-09'))
  assert.deepEqual(quiet.days, [['borrowed', 'compte pea, actif fund, 2 jours à partir du 2026-03-07']])
})

test('of several days, the most one of them moves is said', () => {
  const said = borrowing('2026-03-09')
  // Ten on March 7th, then twenty.
  said.prices.fund = { '2026-03-01': '10.00000000', '2026-03-08': '20.00000000' }
  const { told } = expected(said, { amounts: true })
  assert.deepEqual(told.days, [
    ['borrowed', 'compte pea, actif fund, 2 jours à partir du 2026-03-07 : +100.00 €'],
  ])
})

test('what was sold ahead is only told where it moves what the asset is worth', () => {
  const said = borrowing('2026-03-09')
  // Without a price, nothing is taken from anyone.
  const free = expected({ ...said, prices: {}, ...worthOn({ '2026-03-07': '0.00', '2026-03-09': '0.00' }) })
  assert.deepEqual(free.told.days, [])

  // Short by five until tomorrow: the other account has the same ten as both had once it came.
  const operations = [
    trade('1', 'buy', 10, '10.00', '2026-03-06', { accountId: 'cto' }),
    trade('2', 'sell', 5, '5.00', '2026-03-07'),
    trade('3', 'buy', 5, '20.00', '2026-03-11'),
  ]
  const ten = line(['10.00000000', '1.00000000', '10.00', '100.00', '90.00'], { accountId: 'cto' })
  const wholes = [whole(line(['10.00000000', '2.50000000', '25.00', '100.00', '75.00']))]
  const { held, told, uncovered } = expected({ operations, lines: [ten], wholes })
  assert.deepEqual(held.wholes, [whole(ten)])
  assert.deepEqual([told.accounts, uncovered], [[], []])
  assert.deepEqual(told.wholes, [['sharedCost', 'actif fund']])
})

test('an account that has none left is no account that sold ahead', () => {
  // The fund on two accounts, 3.335 on each, and bought then sold on a third.
  const gone = { accountId: 'old' }
  const operations = [
    trade('3', 'buy', 1, '1.00', '2026-03-01', gone),
    trade('4', 'sell', 1, '1.00', '2026-03-02', gone),
    ...THIRDS.operations,
  ]
  const { told } = expected({ ...THIRDS, operations })
  assert.deepEqual(told.accounts, [['shared', 'actif fund']])
})

test('a line sold that no purchase ever covers is let through by nothing when its asset is on another account', () => {
  const { told, uncovered } = expected(borrowing())
  assert.deepEqual(uncovered, ['compte pea, actif fund'])
  assert.deepEqual([...told.accounts, ...told.days], [])
  // Alone on its account, nothing takes its shares from anywhere.
  const alone = expected({ operations: [trade('2', 'sell', 5, '5.00', '2026-03-07')] })
  assert.deepEqual(alone.uncovered, [])
  // Nor another asset, on another account.
  const other = trade('1', 'buy', 7, '7.00', '2026-03-06', { accountId: 'cto', assetId: 'token' })
  const beside = expected({
    assets: [FUND, TOKEN],
    operations: [other, trade('2', 'sell', 5, '5.00', '2026-03-07')],
  })
  assert.deepEqual(beside.uncovered, [])
})

const movement = (id, source, target, amount, day, waiting = false) => ({
  id,
  source,
  target,
  amount,
  day,
  waiting,
})
/** 100 put in, as read on each day from March 9th, and the days of the movements. */
const putIn = (contributions, days) => ({
  accounts: [account('pea', ['0.00', '0.00', '0.00', contributions, `-${contributions}`, 0, ''])],
  until: '2026-03-11',
  days: { value: days, cash: days, contributions: days },
})
const days = (...[first, second, third]) => ({
  '2026-03-09': first,
  '2026-03-10': second,
  '2026-03-11': third,
})

test('a transfer to come puts nothing in yet, and each day already counted it on its own', () => {
  const said = putIn('600.00', days('100.00', '100.00', '600.00'))
  const movements = [movement('m1', 'bank', 'pea', '500.00', '2026-03-11')]
  const { held, told } = expected({ ...said, movements })
  assert.deepEqual(held.accounts, [account('pea', ['0.00', '0.00', '0.00', '100.00', '-100.00', 0, ''])])
  assert.deepEqual(held.days, said.days)
  assert.deepEqual(told.accounts, [['transferToCome', 'movement m1']])
  assert.deepEqual(told.days, [])
  // Out of the account, and today: one comes back, the other is there already.
  const out = [
    movement('m1', 'pea', 'bank', '50.00', '2026-03-12'),
    movement('m2', 'bank', 'pea', '9.00', TODAY),
  ]
  const back = expected({ ...said, movements: out })
  assert.equal(back.held.accounts[0].contributions, '650.00')
  assert.deepEqual(back.told.accounts, [['transferToCome', 'movement m1']])
  // From one account that holds to another, each on its side.
  const between = expected({
    ...{ movements: [movement('m1', 'pea', 'cto', '50.00', '2026-03-12')] },
    accounts: [account('cto', ['0.00', '0.00', '0.00', '50.00', '-50.00', 0, '']), said.accounts[0]],
  })
  assert.deepEqual(
    between.held.accounts.map(({ contributions }) => contributions),
    ['0.00', '650.00'],
  )
  assert.deepEqual(between.told.accounts, [['transferToCome', 'movement m1']])
})

test('a transfer to itself puts nothing in, on no day', () => {
  const said = putIn('600.00', days('100.00', '600.00', '600.00'))
  const movements = [movement('m1', 'pea', 'pea', '500.00', '2026-03-10')]
  const { held, told } = expected({ ...said, movements })
  assert.equal(held.accounts[0].contributions, '100.00')
  assert.equal(held.accounts[0].performance, '-100.00')
  const flat = days('100.00', '100.00', '100.00')
  assert.deepEqual(held.days, { value: flat, cash: flat, contributions: flat })
  assert.deepEqual(told.accounts, [['toItself', 'movement m1']])
  assert.deepEqual(told.days, [['toItself', 'movement m1']])
})

test('a purchase not debited yet takes nothing out, whatever its day', () => {
  const said = putIn('70.00', days('100.00', '70.00', '70.00'))
  const movements = [
    movement('m1', 'pea', null, '30.00', '2026-03-10', true),
    // Debited since, or of an account that holds nothing.
    movement('m2', 'pea', null, '9.00', '2026-03-09'),
    movement('m3', 'bank', null, '9.00', '2026-03-09', true),
  ]
  const { held, told } = expected({ ...said, movements })
  assert.equal(held.accounts[0].contributions, '100.00')
  const flat = days('100.00', '100.00', '100.00')
  assert.deepEqual(held.days, { value: flat, cash: flat, contributions: flat })
  assert.deepEqual(told.accounts, [['undebited', 'movement m1']])
  assert.deepEqual(told.days, [['undebited', 'movement m1']])
})

test('what changes no day compared is told of the account, and not of the days', () => {
  const said = putIn('600.00', days('100.00', '100.00', '100.00'))
  const movements = [
    // After the last day, and from one account that holds to another, where one gives what the other gets.
    movement('m1', 'pea', null, '30.00', '2026-03-12', true),
    movement('m2', 'pea', 'cto', '40.00', '2026-03-10', true),
  ]
  const { held, told } = expected({
    ...{ ...said, movements },
    accounts: [account('cto', EMPTY), said.accounts[0]],
  })
  assert.deepEqual(held.days, said.days)
  assert.deepEqual(told.accounts, [
    ['undebited', 'movement m1'],
    ['undebited', 'movement m2'],
  ])
  assert.deepEqual(told.days, [])
})

test('an ISIN is given in capitals, or not at all without the form and the check digit of one', () => {
  const instrument = (isin) => JSON.stringify(['euronext', 'FR0000120073-XPAR', 'AIR LIQUIDE', isin])
  for (const [said, given] of [
    ['FR0000120073', 'FR0000120073'],
    ['US0378331005', 'US0378331005'],
    [' fr0000120073 ', 'FR0000120073'],
    ['FR0000120072', null],
    ['FR000012007', null],
    ['', null],
    [null, null],
  ]) {
    const { held, told } = expected({ assets: [{ ...FUND, instrument: instrument(said) }] })
    assert.equal(held.assets[0].instrument, instrument(given), `${said}`)
    assert.deepEqual(told.assets, said === given ? [] : [['isin', 'actif fund']])
  }
})

test('an operation after the last day compared is named, since no day shows it', () => {
  const operations = [trade('1', 'buy', 1, '1.00', '2026-04-30'), trade('2', 'buy', 1, '1.00', '2099-01-01')]
  const { told } = expected({
    operations,
    lines: [line(['2.00000000', '1.00000000', '2.00', '20.00', '18.00'])],
  })
  assert.deepEqual(told.days, [['beyond', 'opération 2']])
})

test('beyond 45 days the history goes by month, and the first of two equal days is the best', () => {
  const everyDay = Array.from({ length: 50 }, (_, n) =>
    new Date(Date.UTC(2026, 0, 20 + n)).toISOString().slice(0, 10),
  )
  const flat = (figure) => Object.fromEntries(everyDay.map((day) => [day, figure(day)]))
  const late = (day) => (day >= '2026-02-10' ? '600.00' : '100.00')
  const said = {
    ...putIn('600.00', {}),
    until: everyDay.at(-1),
    days: {
      ...{ value: flat(late), cash: flat(late), contributions: flat(late) },
      start: { '2026-01-20': 'month 100.00 100.00 0.00' },
      end: { '2026-03-10': 'month 600.00 600.00 0.00' },
      high: { '2026-01-20': 'month 100.00 100.00 0.00' },
      low: { '2026-01-20': 'month 100.00 100.00 0.00' },
      milestones: {
        '2026-01-31': 'month 100.00 100.00 0.00',
        '2026-02-28': 'month 600.00 600.00 0.00',
        '2026-03-10': 'month 600.00 600.00 0.00',
      },
    },
    movements: [movement('m1', 'pea', 'pea', '500.00', '2026-02-10')],
  }
  const { start, end, milestones } = expected(said).held.days
  const month = 'month 100.00 100.00 0.00'
  assert.deepEqual([start, end], [{ '2026-01-20': month }, { '2026-03-10': month }])
  assert.deepEqual(milestones, { '2026-01-31': month, '2026-02-28': month, '2026-03-10': month })
  // Up to 45, a day each.
  const short = Object.fromEntries(everyDay.slice(0, 45).map((day) => [day, '600.00']))
  const daily = (day) => ({ [day]: 'day 600.00 600.00 0.00' })
  const first = daily('2026-01-20')
  const picked = { start: first, end: daily(everyDay[44]), high: first, low: first }
  const byDay = expected({
    ...{ ...said, until: everyDay[44], movements: [{ ...said.movements[0], day: '2026-01-21' }] },
    days: {
      ...{ value: short, cash: short, contributions: short, ...picked },
      milestones: Object.assign({}, ...Object.keys(short).map(daily)),
    },
  })
  assert.equal(Object.keys(byDay.held.days.milestones).length, 45)
  assert.deepEqual(byDay.held.days.end, { [everyDay[44]]: 'day 100.00 100.00 0.00' })
  // Days picked some other way are no longer what follows from the days: they stay.
  said.days.high = { '2026-01-21': month }
  assert.deepEqual(expected(said).held.days.high, said.days.high)
})

/** The two sides of a comparison where only the investments of one person are read. */
function sides(said) {
  const { person, facts } = read(said)
  const rest = {
    ...{ accounts: [], curve: {}, days: [], months: [], commitments: [] },
    ...{ returned: {}, linked: {}, nets: {}, claims: [] },
  }
  const side = (held) => ({
    people: [{ ...rest, ...person, held }],
    tables: {},
    payments: { commitments: {}, astray: [] },
    recoveries: {
      ...{ refunds: { targets: {}, astray: [] }, fundings: { targets: {}, astray: [] }, disordered: [] },
      overRule: {},
    },
    investments: { ...facts, plans: { targets: {}, astray: [] }, overRule: { soldFirst: [], belowZero: [] } },
  })
  const { held } = expectedOf(person, facts)
  return { before: side(person.held), after: side({ ...structuredClone(held), byEntries: true }) }
}

test('what the new version counts otherwise is told under its check, and anything beside it is a gap', () => {
  const { before, after } = sides({ operations: batch(), ...WHOLE_COST })
  const checks = compare(before, after)
  assert.equal(isClean(checks), true)
  assert.match(
    report(checks),
    /^Positions : identique\n {2}à part, .+ : 1 ligne\n {4}compte pea, actif fund, le 2026-03-02, utilisateur user-1$/m,
  )
  const gaps = (change) => {
    const wrong = structuredClone(after)
    change(wrong.people[0].held)
    return compare(before, wrong).flatMap(({ gaps }) => gaps)
  }
  for (const [figure, label] of [
    ['costBasis', 'coût'],
    ['gain', 'gain'],
  ])
    assert.deepEqual(
      gaps(({ lines }) => {
        lines[0][figure] = '500.01'
      }),
      [`compte pea, actif fund (${label}), utilisateur user-1`],
    )
  // Read as the version before did: the fix is not there.
  const same = gaps((held) => Object.assign(held, structuredClone(before.people[0].held)))
  assert.ok(same.includes('compte pea, actif fund (coût moyen, coût, gain), utilisateur user-1'))
  assert.ok(same.includes('tous les comptes (masses), utilisateur user-1'))
})

test('a line no purchase covers stops the delivery with the reason, though nothing else moves', () => {
  const { before, after } = sides(borrowing())
  const [{ gaps }, ...others] = compare(before, after).filter(({ gaps }) => gaps.length)
  assert.deepEqual(others, [])
  assert.deepEqual(gaps, [
    "compte pea, actif fund, vendu sans aucun achat qui le couvre, et l'actif est aussi sur un autre compte, utilisateur user-1",
  ])
})

test('no euro is said unless asked for, and then only of an asset on several accounts', () => {
  const { before, after } = sides(THIRDS)
  assert.doesNotMatch(report(compare(before, after)), /\d[.,]\d{2}|€/)
  const asked = report(compare(before, after, { amounts: true }))
  const withEuros = asked.split('\n').filter((row) => row.includes('€'))
  assert.equal(withEuros.length, 2)
  for (const row of withEuros) assert.match(row, /^ {4}actif fund.* : \+0\.01 €, utilisateur user-1$/)
})

test('two versions that both read by their entries are compared as they are', () => {
  const { before, after } = sides({ operations: batch(), ...WHOLE_COST })
  before.people[0].held.byEntries = true
  assert.equal(isClean(compare(before, after)), false)
  assert.equal(isClean(compare(before, before)), true)
  assert.doesNotMatch(report(compare(before, before)), /à part/)
})
