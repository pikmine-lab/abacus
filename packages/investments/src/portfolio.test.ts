import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { recordCashEntry } from '@abacus/ledger'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { holdingsValue, portfolio, valuationHistory } from './portfolio.ts'
import type { AssetNature, OperationType } from './vocabulary.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'portfolio-owner'
const STRANGER = 'portfolio-stranger'
const on = (day: string) => day as CalendarDate
const TODAY = on('2026-08-21')

async function empty(): Promise<void> {
  await inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user, market.instrument cascade`
  })
}

beforeEach(async () => {
  await empty()
  for (const id of [OWNER, STRANGER])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
})
after(async () => {
  await empty()
  await closeDb()
})

interface Opened {
  behavior?: string
  openingBalance?: string
  openedOn?: string
  userId?: string
}

async function account(name: string, opened: Opened = {}): Promise<string> {
  const { behavior = 'investment', openingBalance = '0', openedOn = null, userId = OWNER } = opened
  const [row] = await db()<[{ id: string }]>`
    insert into ledger.account (user_id, name, behavior, opening_balance, opened_on)
    values (${userId}, ${name}, ${behavior}, ${openingBalance}, ${openedOn}) returning id
  `
  return row.id
}

async function instrument(reference: string, kind = 'fund'): Promise<string> {
  const [row] = await db()<[{ id: string }]>`
    insert into market.instrument (kind, price_source, price_source_ref, name)
    values (${kind}, 'yahoo', ${reference}, ${reference}) returning id
  `
  return row.id
}

/** Its last price, and the closes before it. */
async function quote(instrumentId: string, price: string, at: string, closes: [string, string][] = []) {
  await db()`
    insert into market.instrument_quote (instrument_id, price, currency, quoted_at)
    values (${instrumentId}, ${price}, 'EUR', ${at})
  `
  for (const [day, close] of closes)
    await db()`
      insert into market.instrument_price (instrument_id, quoted_on, price) values (${instrumentId}, ${day}, ${close})
    `
}

async function asset(
  name: string,
  { nature = null, instrumentId = null, userId = OWNER }: AssetInput = {},
): Promise<string> {
  const [row] = await db()<[{ id: string }]>`
    insert into investments.asset (user_id, name, nature, instrument_id)
    values (${userId}, ${name}, ${nature}, ${instrumentId}) returning id
  `
  return row.id
}

interface AssetInput {
  nature?: AssetNature | null
  instrumentId?: string | null
  userId?: string
}

/** A price typed by hand: the last one typed is the price, and each stays in the history. */
async function typed(assetId: string, price: string, day: string): Promise<void> {
  await db()`update investments.asset set manual_price = ${price}, manual_priced_on = ${day} where id = ${assetId}`
  await db()`insert into investments.asset_price (asset_id, quoted_on, price) values (${assetId}, ${day}, ${price})`
}

interface Done {
  quantity?: string
  amount: string
  userId?: string
}

/** What happened inside an account, with the cash it moved there. */
async function operation(
  type: OperationType,
  accountId: string,
  assetId: string | null,
  day: string,
  { quantity, amount, userId = OWNER }: Done,
): Promise<void> {
  const entry = await recordCashEntry(db(), userId, {
    accountId,
    happenedOn: on(day),
    amount: type === 'buy' || type === 'fee' ? `-${amount}` : amount,
  })
  await db()`
    insert into investments.investment_operation
      (user_id, account_id, asset_id, type, quantity, amount, operated_on, cash_entry_id)
    values (${userId}, ${accountId}, ${assetId}, ${type}, ${quantity ?? null}, ${amount}, ${day}, ${entry})
  `
}

const buy = (accountId: string, assetId: string, day: string, quantity: string, amount: string) =>
  operation('buy', accountId, assetId, day, { quantity, amount })

/** Money between two accounts of the person. */
const transfer = (from: string, to: string, day: string, amount: string) => db()`
  insert into ledger.movement (user_id, happened_on, amount, source_account_id, target_account_id)
  values (${OWNER}, ${day}, ${amount}, ${from}, ${to})
`

/** An account and the one that pays into it, and an asset priced by hand on these days. */
async function pricedAsset(prices: [string, string][]) {
  const checking = await account('Checking', { behavior: 'payment' })
  const pea = await account('PEA')
  const house = await asset('House share')
  for (const [day, price] of prices) await typed(house, price, day)
  return { checking, pea, house }
}

const figuresOf = (masses: readonly { nature: string; value: string; gain: string | null }[]) =>
  masses.map(({ nature, value, gain }) => [nature, value, gain])
const namesOf = (lines: readonly { assetName: string }[]) => lines.map(({ assetName }) => assetName)

test('an account returns its dividends less its fees, and no return while a line has no price', async () => {
  const checking = await account('Checking', { behavior: 'payment' })
  const pea = await account('PEA')
  const world = await instrument('CW8.PA')
  await quote(world, '700', '2026-08-21T15:35:00Z')
  const fund = await asset('World', { instrumentId: world })
  const house = await asset('House share')
  await transfer(checking, pea, '2026-08-01', '2000')
  await buy(pea, fund, '2026-08-05', '2', '1300')
  await operation('fee', pea, null, '2026-08-05', { amount: '10' })
  await operation('dividend', pea, fund, '2026-08-12', { amount: '30' })
  await buy(pea, house, '2026-08-13', '1', '500')

  const partial = await portfolio(db(), OWNER, TODAY)
  assert.deepEqual(
    partial.accounts.map(({ name, unpriced, totalReturn, netContributions }) => [
      name,
      unpriced,
      totalReturn,
      netContributions,
    ]),
    [['PEA', 1, null, '2000.00']],
  )

  await typed(house, '520', '2026-08-20')
  const whole = await portfolio(db(), OWNER, TODAY)
  // The cash is 2000 - 1300 - 10 + 30 - 500. The return is 100 of gain on the fund, 20 on
  // the house share, 30 of dividend, 10 of fees.
  const totals = {
    value: '2140.00',
    cash: '220.00',
    holdings: '1920.00',
    costBasis: '1800.00',
    gain: '120.00',
    netContributions: '2000.00',
    totalReturn: '140.00',
    unpriced: 0,
  }
  const fundLine = {
    accountId: pea,
    assetId: fund,
    assetName: 'World',
    nature: 'fund' as const,
    quantity: '2.00000000',
    averageCost: '650.00000000',
    costBasis: '1300.00',
    price: '700.00000000',
    pricedAt: new Date('2026-08-21T15:35:00Z'),
    manualPrice: false,
    value: '1400.00',
    gain: '100.00',
  }
  const houseLine = {
    accountId: pea,
    assetId: house,
    assetName: 'House share',
    nature: 'other' as const,
    quantity: '1.00000000',
    averageCost: '500.00000000',
    costBasis: '500.00',
    price: '520.00000000',
    // The day it was typed for, at midnight UTC.
    pricedAt: new Date('2026-08-20T00:00:00Z'),
    manualPrice: true,
    value: '520.00',
    gain: '20.00',
  }
  const masses = [
    {
      nature: 'fund' as const,
      positions: [fundLine],
      value: '1400.00',
      costBasis: '1300.00',
      gain: '100.00',
      unpriced: 0,
    },
    {
      nature: 'other' as const,
      positions: [houseLine],
      value: '520.00',
      costBasis: '500.00',
      gain: '20.00',
      unpriced: 0,
    },
  ]
  const held = ({ accountId: _, ...line }: typeof fundLine | typeof houseLine) => line
  assert.deepEqual(whole, {
    accounts: [{ accountId: pea, name: 'PEA', ...totals, positions: [fundLine, houseLine], masses }],
    masses,
    totals,
    assets: [held(fundLine), held(houseLine)],
    since: '2026-08-05',
  })
})

test('the opening of an account is money put in, never a gain', async () => {
  const pea = await account('PEA', { openingBalance: '5000', openedOn: '2026-01-02' })
  const shares = await asset('Unlisted shares', { nature: 'equity' })
  // What was already held is declared by its purchase, which spends that cash.
  await buy(pea, shares, '2026-01-03', '10', '2000')
  await typed(shares, '200', '2026-01-03')

  const { totals } = await portfolio(db(), OWNER, TODAY)
  assert.deepEqual(
    [totals.cash, totals.netContributions, totals.value, totals.totalReturn],
    ['3000.00', '5000.00', '5000.00', '0.00'],
  )
  const read = await valuationHistory(db(), OWNER, { from: on('2026-01-03'), to: on('2026-01-03') })
  assert.deepEqual(read?.days, [
    {
      day: '2026-01-03',
      value: '5000.00',
      holdings: '2000.00',
      contributions: '5000.00',
      performance: '0.00',
    },
  ])
})

test('a transfer or an opening dated ahead is no money put in before its day', async () => {
  const { checking, pea, house } = await pricedAsset([['2026-08-01', '100']])
  const late = await account('Late', { openingBalance: '700', openedOn: '2026-08-24' })
  await transfer(checking, pea, '2026-08-01', '100')
  await buy(pea, house, '2026-08-01', '1', '100')
  await transfer(checking, pea, '2026-08-23', '500')

  const returnsOn = async (day: string) => {
    const { accounts, totals } = await portfolio(db(), OWNER, on(day))
    const curve = await valuationHistory(db(), OWNER, { to: on(day) })
    const { value, holdings, netContributions, totalReturn } = totals
    // The last day of the curve says the same.
    assert.deepEqual(curve?.history.end, {
      day,
      value,
      holdings,
      contributions: netContributions,
      performance: totalReturn,
    })
    return accounts.map(({ accountId, netContributions, totalReturn }) => [
      accountId === late,
      netContributions,
      totalReturn,
    ])
  }
  assert.deepEqual(await returnsOn('2026-08-22'), [
    [true, '0.00', '0.00'],
    [false, '100.00', '0.00'],
  ])
  assert.deepEqual(await returnsOn('2026-08-23'), [
    [true, '0.00', '0.00'],
    [false, '600.00', '0.00'],
  ])
  assert.deepEqual(await returnsOn('2026-08-24'), [
    [true, '700.00', '0.00'],
    [false, '600.00', '0.00'],
  ])
})

test('a purchase or a sale dated ahead changes nothing of what is held before its day', async () => {
  const pea = await account('PEA', { openingBalance: '2000', openedOn: '2026-08-01' })
  const [fund, later] = [await asset('Fund'), await asset('Later')]
  await typed(fund, '110', '2026-08-01')
  await typed(later, '50', '2026-08-01')
  await buy(pea, fund, '2026-08-20', '4', '400')
  await buy(pea, later, '2026-08-22', '1', '50')
  await buy(pea, fund, '2026-08-22', '4', '480')
  await operation('sell', pea, fund, '2026-08-23', { quantity: '2', amount: '220' })

  const heldOn = async (day: string) => {
    const { totals, assets, accounts } = await portfolio(db(), OWNER, on(day))
    assert.deepEqual(await holdingsValue(db(), OWNER, on(day)), { value: totals.holdings, unpriced: 0 })
    // The last day of the curve says the same.
    const curve = await valuationHistory(db(), OWNER, { to: on(day) })
    assert.deepEqual(
      [curve?.history.end.value, curve?.history.end.performance],
      [totals.value, totals.totalReturn],
    )
    assert.deepEqual(
      accounts[0]!.positions.map(({ accountId: _, ...line }) => line),
      assets,
    )
    return assets.map(({ assetName, quantity, averageCost }) => [assetName, quantity, averageCost])
  }
  assert.deepEqual(await heldOn('2026-08-21'), [['Fund', '4.00000000', '100.00000000']])
  assert.deepEqual(await heldOn('2026-08-22'), [
    ['Fund', '8.00000000', '110.00000000'],
    ['Later', '1.00000000', '50.00000000'],
  ])
  assert.deepEqual(await heldOn('2026-08-23'), [
    ['Fund', '6.00000000', '110.00000000'],
    ['Later', '1.00000000', '50.00000000'],
  ])
})

test('the gain is not said while a line has no price, on its account as on the whole', async () => {
  const [pea, broker] = [await account('PEA'), await account('Broker')]
  const [fund, house] = [await asset('Fund'), await asset('House share')]
  await buy(pea, fund, '2026-08-02', '1', '100')
  await buy(broker, house, '2026-08-03', '1', '500')
  await typed(fund, '130', '2026-08-04')

  const gains = async () => {
    const { accounts, totals } = await portfolio(db(), OWNER, TODAY)
    return [...accounts, totals].map(({ gain, costBasis, unpriced }) => [gain, costBasis, unpriced])
  }
  // Its whole cost would show as a loss.
  assert.deepEqual(await gains(), [
    [null, '500.00', 1],
    ['30.00', '100.00', 0],
    [null, '600.00', 1],
  ])
  await typed(house, '480', '2026-08-04')
  assert.deepEqual(await gains(), [
    ['-20.00', '500.00', 0],
    ['30.00', '100.00', 0],
    ['10.00', '600.00', 0],
  ])
})

test('a transfer from an account to itself is no money put in, neither in the portfolio nor in the curve', async () => {
  const { pea, house } = await pricedAsset([['2026-08-01', '100']])
  await db()`update ledger.account set opening_balance = 100, opened_on = '2026-08-01' where id = ${pea}`
  await buy(pea, house, '2026-08-01', '1', '100')
  await transfer(pea, pea, '2026-08-02', '500')

  const { totals } = await portfolio(db(), OWNER, TODAY)
  assert.deepEqual(
    [totals.cash, totals.netContributions, totals.totalReturn, totals.value],
    ['0.00', '100.00', '0.00', '100.00'],
  )
  const curve = await valuationHistory(db(), OWNER, { to: on('2026-08-02') })
  assert.deepEqual(curve?.history.end, {
    day: '2026-08-02',
    value: '100.00',
    holdings: '100.00',
    contributions: '100.00',
    performance: '0.00',
  })
})

test('a deferred purchase takes money out on the day it is debited, in the portfolio as in the curve', async () => {
  // A checking account until its first operation: the card stayed.
  const old = await account('Old checking', { openingBalance: '100', openedOn: '2026-01-01' })
  await operation('fee', old, null, '2026-01-02', { amount: '1' })
  const [card] = await db()<[{ id: string }]>`
    insert into ledger.card (user_id, name, account_id, expiry_month, debit_mode,
                             statement_day, statement_shift, debit_day, debit_shift)
    values (${OWNER}, 'Blue', ${old}, '2030-01-01', 'deferred', 31, 'none', 4, 'none') returning id
  `
  const [statement] = await db()<[{ id: string }]>`
    insert into ledger.card_statement (card_id, cut_off_on, due_on)
    values (${card.id}, '2026-01-31', '2026-02-04') returning id
  `
  await db()`
    with shop as (insert into ledger.actor (user_id, name) values (${OWNER}, 'Shop') returning id)
    insert into ledger.movement (user_id, happened_on, amount, source_account_id, target_actor_id,
                                 card_id, card_statement_id, purchased_on)
    select ${OWNER}, '2026-02-04', 30, ${old}, id, ${card.id}, ${statement.id}, '2026-01-20' from shop
  `

  /** What the portfolio says on each day, which the curve has to say too. */
  const readOn = async (...days: string[]) => {
    const curve = await valuationHistory(db(), OWNER, { to: on(days.at(-1)!) })
    return await Promise.all(
      days.map(async (day) => {
        const { totals } = await portfolio(db(), OWNER, on(day))
        const { value, holdings, netContributions, totalReturn } = totals
        assert.deepEqual(
          curve?.days.find((point) => point.day === day),
          { day, value, holdings, contributions: netContributions, performance: totalReturn },
        )
        return [value, netContributions, totalReturn]
      }),
    )
  }
  // Bought in January, and its statement not debited yet: nothing left the account.
  assert.deepEqual(await readOn('2026-01-20', '2026-02-04'), [
    ['99.00', '100.00', '-1.00'],
    ['99.00', '100.00', '-1.00'],
  ])
  // Debited a day late, which is then the day of its purchases.
  await db()`update ledger.card_statement set debited_on = '2026-02-05' where id = ${statement.id}`
  await db()`update ledger.movement set happened_on = '2026-02-05' where card_statement_id = ${statement.id}`
  assert.deepEqual(await readOn('2026-02-04', '2026-02-05'), [
    ['99.00', '100.00', '-1.00'],
    ['69.00', '70.00', '-1.00'],
  ])
})

test('the lines of an account gather by nature, each mass with its totals, the one worth the most first', async () => {
  const broker = await account('Broker')
  const fund = await asset('Home fund', { nature: 'fund' })
  const shares = await asset('Unlisted shares', { nature: 'equity' })
  const house = await asset('House share', { nature: 'real_estate' })
  await buy(broker, fund, '2026-01-05', '10', '1000')
  await buy(broker, shares, '2026-01-05', '5', '500')
  await buy(broker, house, '2026-01-05', '2', '2000')
  await typed(fund, '150', '2026-08-20')
  await typed(shares, '80', '2026-08-20')

  const { accounts } = await portfolio(db(), OWNER, TODAY)
  const masses = accounts[0]!.masses
  assert.deepEqual(figuresOf(masses), [
    ['fund', '1500.00', '500.00'],
    ['equity', '400.00', '-100.00'],
    // Nothing has a price here, so nothing is said of its gain.
    ['real_estate', '0.00', null],
  ])
  assert.deepEqual(
    masses.map(({ positions }) => namesOf(positions)),
    [['Home fund'], ['Unlisted shares'], ['House share']],
  )
  assert.deepEqual(
    masses.map(({ unpriced, costBasis }) => [unpriced, costBasis]),
    [
      [0, '1000.00'],
      [0, '500.00'],
      [1, '2000.00'],
    ],
  )
})

test('the masses of the whole portfolio span the accounts, each line with the cost of its own', async () => {
  const pea = await account('PEA')
  const broker = await account('Broker')
  const fund = await asset('Home fund', { nature: 'fund' })
  const other = await asset('Other fund', { nature: 'fund' })
  const shares = await asset('Unlisted shares', { nature: 'equity' })
  await buy(pea, fund, '2026-01-05', '10', '1000')
  await buy(broker, fund, '2026-01-05', '4', '600')
  await buy(broker, other, '2026-01-05', '1', '100')
  await buy(pea, shares, '2026-01-05', '5', '500')
  await typed(fund, '150', '2026-08-20')
  await typed(other, '120', '2026-08-20')
  await typed(shares, '80', '2026-08-20')

  const { accounts, masses } = await portfolio(db(), OWNER, TODAY)
  assert.deepEqual(
    accounts.map(({ name }) => name),
    ['Broker', 'PEA'],
  )
  assert.deepEqual(figuresOf(masses), [
    ['fund', '2220.00', '520.00'],
    ['equity', '400.00', '-100.00'],
  ])
  assert.deepEqual(
    masses[0]!.positions.map(({ assetName, accountId, averageCost, value }) => [
      assetName,
      accountId,
      averageCost,
      value,
    ]),
    [
      ['Home fund', pea, '100.00000000', '1500.00'],
      ['Home fund', broker, '150.00000000', '600.00'],
      ['Other fund', broker, '100.00000000', '120.00'],
    ],
  )
  // The other way round, the lines turn over inside their mass, and the masses keep their rank.
  const reversed = await portfolio(db(), OWNER, TODAY, { field: 'value', direction: 'asc' })
  assert.deepEqual(
    reversed.masses.map(({ nature, positions }) => [nature, ...positions.map(({ value }) => value)]),
    [
      ['fund', '120.00', '600.00', '1500.00'],
      ['equity', '400.00'],
    ],
  )
})

test('an asset on several accounts comes to what its lines add up to, in every figure', async () => {
  const [pea, broker] = [await account('PEA'), await account('Broker')]
  const fund = await asset('Fund')
  await typed(fund, '33.33', '2026-08-01')
  // Walked as if on one account, the sale would take its share of both purchases out of the cost.
  await buy(pea, fund, '2026-08-02', '1', '100')
  await buy(broker, fund, '2026-08-03', '0.5', '10')
  await operation('sell', pea, fund, '2026-08-04', { quantity: '0.5', amount: '16' })

  const { accounts, assets, totals, masses } = await portfolio(db(), OWNER, TODAY)
  const figures = ({ quantity, averageCost, costBasis, value, gain }: (typeof assets)[number]) => [
    quantity,
    averageCost,
    costBasis,
    value,
    gain,
  ]
  assert.deepEqual(
    accounts.map(({ positions }) => positions.map(figures)),
    [
      [['0.50000000', '20.00000000', '10.00', '16.67', '6.67']],
      [['0.50000000', '100.00000000', '50.00', '16.67', '-33.34']],
    ],
  )
  // Each line is 16.665 before it is rounded: their sum, not that of an asset counted whole.
  assert.deepEqual(assets.map(figures), [['1.00000000', '60.00000000', '60.00', '33.34', '-26.67']])
  assert.deepEqual(assets.map(Object.keys), [
    Object.keys(accounts[0]!.positions[0]!).filter((key) => key !== 'accountId'),
  ])
  assert.deepEqual([totals.holdings, masses[0]!.value, masses[0]!.gain], ['33.34', '33.34', '-26.67'])
  assert.deepEqual(await holdingsValue(db(), OWNER, TODAY), { value: '33.34', unpriced: 0 })
  const curve = await valuationHistory(db(), OWNER, { to: TODAY })
  // Their cash is 100 + 10 - 16 below zero.
  assert.deepEqual([curve?.history.end.value, totals.value], ['-60.66', '-60.66'])
})

test('an asset on one account is its line, to the last decimal', async () => {
  const pea = await account('PEA')
  const [fund, bare] = [await asset('Fund'), await asset('Bare')]
  await typed(fund, '40', '2026-08-01')
  await buy(pea, fund, '2026-08-02', '3', '100')
  // The cost left is 66.666…, which the line shows to the cent and its average to eight decimals.
  await operation('sell', pea, fund, '2026-08-03', { quantity: '1', amount: '35' })
  await buy(pea, bare, '2026-08-02', '7', '10')

  const { accounts, assets } = await portfolio(db(), OWNER, TODAY)
  assert.deepEqual(
    assets,
    accounts[0]!.positions.map(({ accountId: _, ...line }) => line),
  )
  assert.deepEqual(
    assets.map(({ averageCost, costBasis, value, gain, manualPrice, pricedAt }) => [
      averageCost,
      costBasis,
      value,
      gain,
      manualPrice,
      pricedAt,
    ]),
    [
      ['33.33333333', '66.67', '80.00', '13.33', true, new Date('2026-08-01T00:00:00Z')],
      // No price yet: none was typed.
      ['1.42857143', '10.00', null, null, false, null],
    ],
  )
})

test('assets each on an account of their own are rounded together, day by day', async () => {
  const [pea, broker] = [await account('PEA'), await account('Broker')]
  for (const [name, accountId] of [
    ['Fund', pea],
    ['House share', broker],
  ] as const) {
    const id = await asset(name)
    await typed(id, '33.33', '2026-08-01')
    await buy(accountId, id, '2026-08-02', '0.5', '10')
    // Each goes to the other account later, which changes nothing of what the window says.
    await buy(accountId === pea ? broker : pea, id, '2026-08-03', '1', '30')
  }
  const read = await valuationHistory(db(), OWNER, { to: on('2026-08-02') })
  // Twice 16.665, less the 20 spent.
  assert.equal(read?.history.end.value, '13.33')
})

test('a quoted asset takes its nature from its source, and is "other" until the source types it', async () => {
  const broker = await account('Broker')
  for (const [name, kind] of [
    ['Air', 'equity'],
    ['Coin', 'crypto'],
    ['Untyped', 'security'],
    ['World', 'fund'],
  ] as const)
    await buy(
      broker,
      await asset(name, { instrumentId: await instrument(name, kind) }),
      '2026-01-05',
      '1',
      '1',
    )
  await buy(broker, await asset('Bond', { nature: 'bond' }), '2026-01-05', '1', '1')

  const { assets } = await portfolio(db(), OWNER, TODAY)
  assert.deepEqual(
    assets.map(({ assetName, nature }) => [assetName, nature]),
    [
      ['Air', 'equity'],
      ['Bond', 'bond'],
      ['Coin', 'crypto'],
      ['Untyped', 'other'],
      ['World', 'fund'],
    ],
  )
})

test('the lines go by what weighs the most, and one without a price last whichever way they go', async () => {
  const broker = await account('Broker')
  const [alpha, bare, omega] = [await asset('Alpha'), await asset('Bare'), await asset('Omega')]
  await buy(broker, alpha, '2026-01-05', '3', '100')
  await buy(broker, bare, '2026-01-06', '2', '500')
  await buy(broker, omega, '2026-01-06', '1', '900')
  await typed(alpha, '100', '2026-02-01')
  await typed(omega, '920', '2026-02-01')

  for (const [sort, expected] of [
    [undefined, ['Omega', 'Alpha', 'Bare']],
    [{ field: 'value', direction: 'asc' }, ['Alpha', 'Omega', 'Bare']],
    [{ field: 'price', direction: 'asc' }, ['Alpha', 'Omega', 'Bare']],
    [{ field: 'gain', direction: 'desc' }, ['Alpha', 'Omega', 'Bare']],
    [{ field: 'quantity', direction: 'desc' }, ['Alpha', 'Bare', 'Omega']],
    [{ field: 'name', direction: 'desc' }, ['Omega', 'Bare', 'Alpha']],
  ] as const) {
    const { accounts, masses, assets } = await portfolio(db(), OWNER, TODAY, sort)
    assert.deepEqual(namesOf(accounts[0]!.positions), expected)
    assert.deepEqual(namesOf(masses[0]!.positions), expected)
    assert.deepEqual(namesOf(assets), expected)
  }
})

test('what is worth the same goes by name, the lines as the masses', async () => {
  const pea = await account('PEA')
  const broker = await account('Broker')
  // Declared and bought the other way round, and the last name on the first account.
  for (const [name, nature, accountId] of [
    ['Gamma', 'bond', broker],
    ['Beta', 'equity', pea],
    ['Alpha', 'fund', pea],
  ] as const) {
    const id = await asset(name, { nature })
    await buy(accountId, id, '2026-01-05', '1', '100')
    await typed(id, '100', '2026-02-01')
  }

  for (const direction of ['asc', 'desc'] as const) {
    const { accounts, masses, assets } = await portfolio(db(), OWNER, TODAY, { field: 'value', direction })
    assert.deepEqual(
      accounts.map(({ positions }) => namesOf(positions)),
      [['Gamma'], ['Alpha', 'Beta']],
    )
    assert.deepEqual(
      accounts[1]!.masses.map(({ nature }) => nature),
      ['fund', 'equity'],
    )
    assert.deepEqual(
      masses.map(({ nature }) => nature),
      ['fund', 'equity', 'bond'],
    )
    assert.deepEqual(namesOf(assets), ['Alpha', 'Beta', 'Gamma'])
  }
})

test('names go as the database orders them on an account, and as a reader counts across accounts', async () => {
  const broker = await account('Broker')
  for (const name of ['Fund 2', 'Fund 10']) await buy(broker, await asset(name), '2026-01-05', '1', '100')

  const { accounts, masses, assets } = await portfolio(db(), OWNER, TODAY, {
    field: 'name',
    direction: 'asc',
  })
  assert.deepEqual(namesOf(accounts[0]!.positions), ['Fund 10', 'Fund 2'])
  assert.deepEqual(namesOf(assets), ['Fund 10', 'Fund 2'])
  assert.deepEqual(namesOf(masses[0]!.positions), ['Fund 2', 'Fund 10'])
})

test('a closed account still counts, in the value of the holdings as in the portfolio', async () => {
  const closed = await account('Closed')
  const pea = await account('PEA')
  const [fund, bare] = [await asset('Fund'), await asset('Bare')]
  await buy(closed, fund, '2026-01-05', '3', '100')
  await buy(pea, fund, '2026-01-05', '0.5', '20')
  await buy(pea, bare, '2026-01-05', '1', '10')
  await buy(closed, bare, '2026-01-05', '1', '10')
  await typed(fund, '33.33', '2026-02-01')
  await db()`update ledger.account set closed_on = '2026-03-01' where id = ${closed}`

  const { accounts, totals } = await portfolio(db(), OWNER, TODAY)
  assert.deepEqual(
    accounts.map(({ name, holdings, unpriced }) => [name, holdings, unpriced]),
    [
      ['Closed', '99.99', 1],
      ['PEA', '16.67', 1],
    ],
  )
  assert.deepEqual([totals.holdings, totals.unpriced], ['116.66', 2])
  // An asset without a price is left out once, however many accounts hold it.
  assert.deepEqual(await holdingsValue(db(), OWNER, TODAY), { value: '116.66', unpriced: 1 })
})

test('what was sold whole is no line, and its account keeps the cash', async () => {
  const broker = await account('Broker')
  const fund = await asset('Fund')
  await typed(fund, '120', '2026-02-01')
  await buy(broker, fund, '2026-01-05', '2', '200')
  await operation('sell', broker, fund, '2026-01-06', { quantity: '2', amount: '230' })

  const { accounts, assets, totals } = await portfolio(db(), OWNER, TODAY)
  assert.deepEqual([accounts[0]!.positions, accounts[0]!.masses, assets], [[], [], []])
  assert.deepEqual([totals.value, totals.cash, totals.unpriced], ['30.00', '30.00', 0])
  assert.deepEqual(await holdingsValue(db(), OWNER, TODAY), { value: '0.00', unpriced: 0 })
})

test('there is no history before the first operation, which may buy nothing', async () => {
  const pea = await account('PEA', { openingBalance: '50', openedOn: '2026-01-02' })
  await account('Checking', { behavior: 'payment', openingBalance: '900', openedOn: '2026-01-02' })
  assert.equal(await valuationHistory(db(), OWNER, { to: TODAY }), null)
  assert.equal((await portfolio(db(), OWNER, TODAY)).since, null)

  await operation('fee', pea, null, '2026-01-04', { amount: '5' })
  assert.equal((await portfolio(db(), OWNER, TODAY)).since, '2026-01-04')
  const read = await valuationHistory(db(), OWNER, { to: on('2026-01-05') })
  assert.deepEqual(read?.days, [
    { day: '2026-01-04', value: '45.00', holdings: '0.00', contributions: '50.00', performance: '-5.00' },
    { day: '2026-01-05', value: '45.00', holdings: '0.00', contributions: '50.00', performance: '-5.00' },
  ])
})

test('the holdings of a day leave the cash out, and are zero without a price or once all is sold', async () => {
  const pea = await account('PEA', { openingBalance: '1000', openedOn: '2026-01-01' })
  const unpriced = await asset('Unlisted shares')
  const house = await asset('House share')
  await typed(house, '60.005', '2026-01-02')
  await buy(pea, unpriced, '2026-01-01', '1', '100')
  await buy(pea, house, '2026-01-02', '3', '150')
  await operation('sell', pea, house, '2026-01-03', { quantity: '3', amount: '180' })

  const read = await valuationHistory(db(), OWNER, { to: on('2026-01-03') })
  assert.deepEqual(
    read?.days.map(({ holdings, value }) => [holdings, value]),
    [
      ['0.00', '900.00'],
      ['180.02', '930.02'],
      ['0.00', '930.00'],
    ],
  )
})

test('each day is worth the quantity held by then, at the last close known', async () => {
  const { checking, pea, house } = await pricedAsset([
    ['2026-01-15', '90'],
    ['2026-01-18', '95'],
  ])
  const world = await instrument('CW8.PA')
  await quote(world, '12', '2026-01-20T15:35:00Z', [
    ['2026-01-13', '10'],
    ['2026-01-16', '11'],
    ['2026-01-21', '40'],
  ])
  const fund = await asset('World', { instrumentId: world })
  const unpriced = await asset('Unpriced')
  await transfer(checking, pea, '2026-01-02', '1000')
  await operation('fee', pea, null, '2026-01-09', { amount: '1' })
  await buy(pea, house, '2026-01-10', '10', '800')
  await buy(pea, fund, '2026-01-14', '2', '20')
  await buy(pea, unpriced, '2026-01-14', '1', '5')
  await operation('sell', pea, house, '2026-01-17', { quantity: '9', amount: '855' })

  const read = await valuationHistory(db(), OWNER, { from: on('2026-01-09'), to: on('2026-01-20') })
  assert.deepEqual(
    read?.days.map(({ day, value }) => [day, value]),
    [
      ['2026-01-09', '999.00'],
      // Bought before any price was known: the first one there is counts, since what was
      // bought was not worth nothing.
      ['2026-01-10', '1099.00'],
      ['2026-01-11', '1099.00'],
      ['2026-01-12', '1099.00'],
      ['2026-01-13', '1099.00'],
      // 25 are spent, and 2 at 10 come in: what has no price at all counts for nothing.
      ['2026-01-14', '1094.00'],
      ['2026-01-15', '1094.00'],
      ['2026-01-16', '1096.00'],
      ['2026-01-17', '1141.00'],
      ['2026-01-18', '1146.00'],
      ['2026-01-19', '1146.00'],
      ['2026-01-20', '1146.00'],
    ],
  )
  assert.ok(read?.days.every(({ contributions }) => contributions === '1000.00'))
})

test('a price typed before its history was kept counts on every day', async () => {
  const pea = await account('PEA')
  const house = await asset('House share')
  await db()`update investments.asset set manual_price = 90, manual_priced_on = '2026-01-11'`
  await buy(pea, house, '2026-01-10', '10', '800')

  const read = await valuationHistory(db(), OWNER, { to: on('2026-01-12') })
  assert.deepEqual(
    read?.days.map(({ value }) => value),
    ['100.00', '100.00', '100.00'],
  )
})

test('money put in does not move the performance, a price does', async () => {
  const { checking, pea, house } = await pricedAsset([
    ['2026-01-01', '100'],
    ['2026-01-07', '120'],
  ])
  await transfer(checking, pea, '2026-01-01', '1000')
  await buy(pea, house, '2026-01-01', '10', '1000')
  await transfer(checking, pea, '2026-01-05', '1000')

  const read = await valuationHistory(db(), OWNER, { from: on('2026-01-01'), to: on('2026-01-08') })
  assert.ok(read)
  assert.equal(read.history.step, 'day')
  assert.deepEqual(read.history.milestones, read.days)
  const day = (wanted: string) => read.days.find((point) => point.day === wanted)
  assert.deepEqual(day('2026-01-04'), {
    day: '2026-01-04',
    value: '1000.00',
    holdings: '1000.00',
    contributions: '1000.00',
    performance: '0.00',
  })
  assert.deepEqual(day('2026-01-05'), {
    day: '2026-01-05',
    value: '2000.00',
    holdings: '1000.00',
    contributions: '2000.00',
    performance: '0.00',
  })
  assert.equal(day('2026-01-07')?.performance, '200.00')
  assert.equal(read.history.end.performance, '200.00')
})

test('a long window goes by month ends, and keeps a peak between two of them', async () => {
  const { checking, pea, house } = await pricedAsset([
    ['2026-01-01', '100'],
    ['2026-01-15', '300'],
    ['2026-01-16', '100'],
  ])
  await transfer(checking, pea, '2026-01-01', '1000')
  await buy(pea, house, '2026-01-01', '10', '1000')

  const read = await valuationHistory(db(), OWNER, { from: on('2026-01-01'), to: on('2026-03-10') })
  assert.ok(read)
  const { step, milestones, high, low } = read.history
  assert.equal(step, 'month')
  assert.deepEqual(
    milestones.map(({ day }) => day),
    ['2026-01-31', '2026-02-28', '2026-03-10'],
  )
  assert.deepEqual([high.day, high.performance, low.performance], ['2026-01-15', '2000.00', '0.00'])
})

test('a window starts no sooner than the first operation, and has no history when that leaves no day', async () => {
  const { checking, pea, house } = await pricedAsset([['2026-01-05', '100']])
  await transfer(checking, pea, '2026-01-05', '100')
  await buy(pea, house, '2026-01-05', '1', '100')

  const read = await valuationHistory(db(), OWNER, { from: on('2020-01-01'), to: on('2026-01-08') })
  assert.deepEqual([read?.history.from, read?.history.start.day], ['2026-01-05', '2026-01-05'])
  for (const window of [
    { to: on('2026-01-04') },
    { from: on('2020-01-01'), to: on('2026-01-04') },
    { from: on('2026-01-08'), to: on('2026-01-07') },
    { from: on('9999-12-31'), to: on('0001-01-01') },
  ])
    assert.equal(await valuationHistory(db(), OWNER, window), null)
})

test('a window goes through its last century at most, until the last day there is', async () => {
  const { pea, house } = await pricedAsset([['2026-01-05', '100']])
  await buy(pea, house, '2026-01-05', '1', '100')

  const read = await valuationHistory(db(), OWNER, { to: on('9999-12-31') })
  assert.deepEqual(
    [read?.days.length, read?.history.from, read?.history.to, read?.history.end.value],
    [36_525, '9899-12-31', '9999-12-31', '0.00'],
  )
  // An operation dated of the year 202 by mistake: the days that matter are the last ones.
  await operation('fee', pea, null, '0202-01-05', { amount: '1' })
  const late = await valuationHistory(db(), OWNER, { to: TODAY })
  assert.deepEqual([late?.days.length, late?.history.to, late?.history.end.value], [36_525, TODAY, '-1.00'])
})

test('two persons who hold the same instrument each get what is theirs, and nothing of the other', async () => {
  const world = await instrument('CW8.PA')
  await quote(world, '700', '2026-08-21T15:35:00Z', [['2026-08-20', '690']])
  const mine = await asset('World', { instrumentId: world })
  const pea = await account('PEA', { openingBalance: '1000', openedOn: '2026-01-01' })
  await buy(pea, mine, '2026-08-20', '1', '680')
  const window = { from: on('2026-08-20'), to: TODAY }
  const read = async () => [
    await portfolio(db(), OWNER, TODAY),
    await valuationHistory(db(), OWNER, window),
    await holdingsValue(db(), OWNER, TODAY),
  ]
  const alone = await read()

  // Nothing of mine shows to the other, who has declared nothing yet.
  const nothing = {
    value: '0.00',
    cash: '0.00',
    holdings: '0.00',
    costBasis: '0.00',
    gain: '0.00',
    netContributions: '0.00',
    totalReturn: '0.00',
    unpriced: 0,
  }
  assert.deepEqual(await portfolio(db(), STRANGER, TODAY), {
    accounts: [],
    masses: [],
    totals: nothing,
    assets: [],
    since: null,
  })
  assert.equal(await valuationHistory(db(), STRANGER, window), null)
  assert.deepEqual(await holdingsValue(db(), STRANGER, TODAY), { value: '0.00', unpriced: 0 })

  const theirs = { userId: STRANGER }
  const theirAccount = await account('PEA', { ...theirs, openingBalance: '9000', openedOn: '2025-01-01' })
  const theirFund = await asset('World', { ...theirs, instrumentId: world })
  const theirHouse = await asset('House share', theirs)
  await typed(theirHouse, '10', '2026-08-01')
  await operation('buy', theirAccount, theirFund, '2026-07-01', { ...theirs, quantity: '5', amount: '3000' })
  await operation('buy', theirAccount, theirHouse, '2026-08-21', { ...theirs, quantity: '1', amount: '9' })

  assert.deepEqual(await read(), alone)
  const { accounts, since } = await portfolio(db(), STRANGER, TODAY)
  assert.deepEqual([accounts.map(({ accountId }) => accountId), since], [[theirAccount], '2026-07-01'])
  assert.deepEqual(await holdingsValue(db(), STRANGER, TODAY), { value: '3510.00', unpriced: 0 })
})

/** What `read` answers, and how many queries it sent. */
async function counted<T>(read: () => Promise<T>): Promise<{ answer: T; queries: number }> {
  const { options } = db()
  const { debug } = options
  let queries = 0
  options.debug = (_connection, query) => {
    // What the driver asks on each connection it opens, whatever the read is.
    if (!/\bpg_catalog\.pg_type\b/.test(query)) queries++
  }
  try {
    return { answer: await read(), queries }
  } finally {
    options.debug = debug
  }
}

/** The accounts, the assets, their prices and their purchases numbered from one to the other. */
const numbered = (from: number, to: number) =>
  db()
    .unsafe(`
      insert into ledger.account (user_id, name, behavior)
      select '${OWNER}', 'Broker ' || n, 'investment' from generate_series(${from}, ${to}) n;
      insert into market.instrument (kind, price_source, price_source_ref, name)
      select 'fund', 'yahoo', 'N' || n, 'N' || n from generate_series(${from}, ${to}) n;
      insert into market.instrument_price (instrument_id, quoted_on, price)
      select i.id, day::date, 10 + n
      from generate_series(${from}, ${to}) n join market.instrument i on i.price_source_ref = 'N' || n,
           generate_series('2026-08-01'::date, '2026-08-21', '1 day') day;
      insert into market.instrument_quote (instrument_id, price, currency, quoted_at)
      select i.id, 10 + n, 'EUR', '2026-08-21T15:35:00Z'
      from generate_series(${from}, ${to}) n join market.instrument i on i.price_source_ref = 'N' || n;
      insert into investments.asset (user_id, name, instrument_id, manual_price, manual_priced_on)
      select '${OWNER}', 'Fund ' || n, i.id, null::numeric, null::date
      from generate_series(${from}, ${to}) n join market.instrument i on i.price_source_ref = 'N' || n
      union all
      select '${OWNER}', 'House ' || n, null, n, '2026-08-01'::date from generate_series(${from}, ${to}) n;
      insert into investments.asset_price (asset_id, quoted_on, price)
      select id, manual_priced_on, manual_price from investments.asset
      where name in (select 'House ' || n from generate_series(${from}, ${to}) n);
      insert into investments.investment_operation (user_id, account_id, asset_id, type, quantity, amount, operated_on)
      select '${OWNER}', b.id, a.id, 'buy', 1, 10, '2026-08-02'
      from generate_series(${from}, ${to}) n
      join ledger.account b on b.name = 'Broker ' || n
      join investments.asset a on a.name in ('Fund ' || n, 'House ' || n);
    `)
    .simple()

test('each read sends the same few queries, whatever is held', async () => {
  const reads = [
    [7, () => portfolio(db(), OWNER, TODAY)],
    [7, () => valuationHistory(db(), OWNER, { to: TODAY })],
    [3, () => holdingsValue(db(), OWNER, TODAY)],
  ] as const
  await numbered(1, 3)
  const few = []
  for (const [, read] of reads) few.push(await counted<unknown>(read))
  await numbered(4, 30)
  for (const [n, [most, read]] of reads.entries()) {
    const many = await counted<unknown>(read)
    assert.notDeepEqual(many.answer, few[n]!.answer)
    assert.deepEqual([few[n]!.queries, many.queries], [most, most])
  }
})

test('five years of daily closes and thousands of operations are valued in under three seconds', async () => {
  await db()
    .unsafe(`
      insert into ledger.account (user_id, name, behavior)
      select '${OWNER}', 'Broker ' || n, 'investment' from generate_series(0, 2) n;
      insert into market.instrument (kind, price_source, price_source_ref, name)
      select 'fund', 'yahoo', 'N' || n, 'N' || n from generate_series(0, 29) n;
      insert into market.instrument_price (instrument_id, quoted_on, price)
      select i.id, day::date, 100 + extract(day from day)
      from market.instrument i, generate_series('2021-08-22'::date, '2026-08-21', '1 day') day;
      insert into investments.asset (user_id, name, instrument_id)
      select '${OWNER}', i.name, i.id from market.instrument i;
      -- Each purchase goes to the next asset and the next account: an asset is on one of them
      -- alone, except for the last two thousand, spread over all of them.
      insert into investments.investment_operation
        (user_id, account_id, asset_id, type, quantity, amount, operated_on, created_at)
      select '${OWNER}', b.id, a.id, 'buy', 0.25, 25, '2021-08-22'::date + n % 1826, now() + n * interval '1 ms'
      from generate_series(1, 5500) n
      join investments.asset a on a.name = 'N' || n % 30
      join ledger.account b on b.name = 'Broker ' || (case when n > 3500 then n / 30 else n end) % 3;
    `)
    .simple()

  const start = performance.now()
  const read = await valuationHistory(db(), OWNER, { from: on('2021-08-22'), to: TODAY })
  const took = performance.now() - start
  // 5 500 quarters of a unit at 121 on the last day, for nothing put in: their cash is not recorded here.
  assert.deepEqual([read?.days.length, read?.history.end.value], [1826, '166375.00'])
  assert.ok(took < 3_000, `It took ${Math.round(took)} ms`)
})
