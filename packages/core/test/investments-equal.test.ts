import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import {
  type AssetNature,
  type Closes,
  DEFAULT_OPERATION_SORT,
  DEFAULT_POSITION_SORT,
  type Holding,
  historyOf,
  holdingsOf,
  lowestOf,
  massesOf,
  natureOf,
  OPERATION_SORTS,
  POSITION_SORTS,
  type Trade,
  worthByDay,
} from '@abacus/investments'
import { INSTRUMENT_KINDS } from '@abacus/market'
import type { CalendarDate } from '@abacus/platform'
import { db } from '../src/db/client.ts'
import {
  assetPrices,
  lowestRunningQuantity,
  positions,
  type ValuationPoint,
  valuationSeries,
} from '../src/db/datasources/investments.ts'
import { natureOf as natureToday } from '../src/domain/nature.ts'
import * as today from '../src/services/investments.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'

/*
 * `@abacus/investments` and the SQL it replaces give the same figures on the
 * same operations, drawn at random from a fixed seed. Goes away with that SQL.
 *
 * Two operations of one line never share their day and their creation here:
 * the SQL orders them by a random identifier, and the module does not always
 * follow it.
 */

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

const day = (text: string) => text as CalendarDate
const END = day('9999-12-31')

/** Numbers from 0 to 1, always the same ones for a seed (mulberry32). */
function drawing(seed: number) {
  let state = seed
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
  const below = (n: number): number => Math.floor(next() * n)
  return {
    below,
    chance: (probability: number): boolean => next() < probability,
    /** From `low` to `high`, as often between 1 and 10 as between 10 and 100. */
    spread: (low: number, high: number): number => low * (high / low) ** next(),
    uuid: (): string => {
      const hex = Array.from({ length: 32 }, () => below(16).toString(16)).join('')
      return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
    },
    shuffled: <T>(items: readonly T[]): T[] => {
      const left = [...items]
      for (let i = left.length - 1; i > 0; i--) {
        const j = below(i + 1)
        ;[left[i], left[j]] = [left[j]!, left[i]!]
      }
      return left
    },
  }
}
type Draw = ReturnType<typeof drawing>

/** A quantity is counted in hundred-millionths here, so that the draw knows exactly what is held. */
const UNIT = 100_000_000n
const unitsOf = (quantity: number): bigint => BigInt(Math.round(quantity * Number(UNIT)))
const written = (units: bigint): string => `${units / UNIT}.${String(units % UNIT).padStart(8, '0')}`

const FIRST_DAY = Date.UTC(2021, 0, 1)
const FIVE_YEARS = 1826
const dayAt = (n: number): CalendarDate =>
  day(new Date(FIRST_DAY + n * 86_400_000).toISOString().slice(0, 10))

interface DrawnAsset {
  id: string
  /** What one unit is traded around. */
  worth: number
}

/**
 * The operations of one line: purchases, sales of a part or of everything, now
 * and then of more than is held or before any purchase, and splits recorded as a
 * purchase of one cent.
 */
function drawLine(draw: Draw, accountId: string, asset: DrawnAsset, length: number) {
  const days = Array.from({ length }, () => draw.below(FIVE_YEARS)).sort((a, b) => a - b)
  let held = 0n
  let recorded = 0
  return days.map((_, n) => {
    // A third of the operations fall on the day of the one before, recorded from a microsecond to a second later.
    const sameDay = n > 0 && draw.chance(0.33)
    if (sameDay) days[n] = days[n - 1]!
    recorded = days[n] === days[n - 1] ? recorded + 1 + draw.below(1_000_000) : draw.below(1e14)
    const buys = held <= 0n ? !draw.chance(0.03) : draw.chance(0.6)
    let units = unitsOf(draw.spread(0.000001, 1_000_000))
    let amount = Math.min(Math.max((Number(units) / 1e8) * asset.worth * draw.spread(0.5, 2), 0.01), 9e9)
    if (buys && held > 0n && draw.chance(0.05)) {
      units = held * BigInt(1 + draw.below(20))
      amount = 0.01
    } else if (!buys && held > 0n && !draw.chance(0.04)) {
      units = draw.chance(0.25) ? held : (held * BigInt(1 + draw.below(999_999))) / 1_000_000n || held
    }
    held += buys ? units : -units
    return {
      id: draw.uuid(),
      account_id: accountId,
      asset_id: asset.id,
      type: buys ? 'buy' : 'sell',
      quantity: written(units),
      amount: amount.toFixed(2),
      operated_on: dayAt(days[n]!),
      recorded,
    }
  })
}

type Priced = 'quoted' | 'by hand' | 'never'

/** What a price is written with, eight decimals: a quote in dollars, once in euros, falls anywhere. */
const priceText = (price: number): string => price.toFixed(8)

async function insertAccounts(userId: string, draw: Draw, count: number): Promise<string[]> {
  const ids = Array.from({ length: count }, draw.uuid)
  for (const [n, id] of ids.entries())
    await db()`
      insert into account (id, user_id, name, behavior, opened_on, opening_balance)
      values (${id}, ${userId}, ${`Account ${n}`}, 'investment', ${dayAt(draw.below(400))},
              ${draw.spread(1, 100_000).toFixed(2)})
    `
  return ids
}

async function insertAsset(userId: string, draw: Draw, n: number, priced: Priced): Promise<DrawnAsset> {
  const [sql, id, instrumentId] = [db(), draw.uuid(), draw.uuid()]
  const worth = draw.spread(0.0001, 10_000)
  const price = priceText(worth * draw.spread(0.2, 5))
  const nature = (['equity', 'fund', 'crypto', 'bond', 'real_estate', 'other'] as const)[n % 6]!
  if (priced === 'by hand')
    await sql`
      insert into asset (id, user_id, name, nature, manual_price, manual_priced_on)
      values (${id}, ${userId}, ${`Asset ${n}`}, ${nature}, ${price}, '2025-12-31')
    `
  else {
    const kind = (['equity', 'fund', 'crypto', 'security'] as const)[n % 4]!
    await sql`
      insert into market.instrument (id, kind, price_source, price_source_ref, name)
      values (${instrumentId}, ${kind}, 'yahoo', ${`REF${n}`}, ${`Instrument ${n}`})
    `
    await sql`
      insert into asset (id, user_id, name, instrument_id)
      values (${id}, ${userId}, ${`Asset ${n}`}, ${instrumentId})
    `
    if (priced === 'quoted')
      await sql`
        insert into market.instrument_quote (instrument_id, price, currency, quoted_at)
        values (${instrumentId}, ${price}, 'EUR', '2025-12-31T17:35:00Z')
      `
  }
  return { id, worth }
}

/** Written in no order: nothing may depend on the one the rows are read in. */
async function insertOperations(userId: string, draw: Draw, lines: ReturnType<typeof drawLine>[]) {
  await db()`
    insert into investment_operation
      (id, user_id, account_id, asset_id, type, quantity, amount, operated_on, created_at)
    select id, ${userId}, account_id, asset_id, type, quantity, amount, operated_on,
           timestamptz '2021-01-01T00:00:00Z' + recorded * interval '1 microsecond'
    from jsonb_to_recordset(${JSON.stringify(draw.shuffled(lines.flat()))}::text::jsonb)
      as drawn(id uuid, account_id uuid, asset_id uuid, type text, quantity numeric, amount numeric,
               operated_on date, recorded bigint)
  `
}

async function tradesOf(userId: string): Promise<Trade[]> {
  return await db()<Trade[]>`
    select id, account_id, asset_id, type, quantity, amount, operated_on,
           to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as recorded_at
    from investment_operation
    where user_id = ${userId} and type in ('buy', 'sell')
  `
}

async function pricesOf(userId: string): Promise<Map<string, string>> {
  const prices = await assetPrices(db(), userId)
  return new Map([...prices].filter((entry): entry is [string, string] => entry[1] !== null))
}

/** What the SQL says of every account, as the module writes it. */
async function holdingsToday(userId: string, accountIds: readonly string[]): Promise<Holding[]> {
  const held: Holding[] = []
  for (const accountId of accountIds)
    for (const line of await positions(db(), userId, accountId)) {
      const { assetId, quantity, averageCost, costBasis, value, gain } = line
      held.push({ accountId, assetId, quantity, averageCost, costBasis, value, gain })
    }
  return held
}

const lineOf = ({ accountId, assetId }: { accountId: string; assetId: string }) => `${accountId} ${assetId}`
const byLine = (held: readonly Holding[]): Holding[] =>
  held.toSorted((a, b) => (lineOf(a) < lineOf(b) ? -1 : 1))

test('every line of a large draw has the same quantity, cost, value and gain', async () => {
  const userId = await seedUser()
  const draw = drawing(192)
  const accounts = await insertAccounts(userId, draw, 20)
  const assets: DrawnAsset[] = []
  for (let n = 0; n < 200; n++)
    assets.push(
      await insertAsset(userId, draw, n, (['quoted', 'by hand', 'quoted', 'never'] as const)[n % 4]!),
    )
  // 4,000 lines of 1 to 13 operations.
  const lines = accounts.flatMap((account, a) =>
    assets.map((asset, n) => drawLine(draw, account, asset, 1 + ((a + n) % 13))),
  )
  await insertOperations(userId, draw, lines)

  const trades = await tradesOf(userId)
  const held = holdingsOf(trades, await pricesOf(userId), END)
  assert.deepEqual(byLine(held), byLine(await holdingsToday(userId, accounts)))

  // What the draw is there for: each of these would make the comparison say less if it were missing.
  const sold = new Map(
    lines.map((line) => [lineOf({ accountId: line[0]!.account_id, assetId: line[0]!.asset_id }), line]),
  )
  assert.ok(trades.length > 27_000)
  assert.ok(held.length > 2_000 && held.length < sold.size)
  assert.ok(held.some(({ value }) => value === null))
  assert.ok(held.some(({ costBasis }) => Number(costBasis) > 1e9))
  assert.ok(held.some(({ quantity }) => Number(quantity) < 0.0001))

  const lowest = Map.groupBy(trades, lineOf)
  for (const [line, traded] of [...lowest].slice(0, 300)) {
    const [accountId, assetId] = line.split(' ') as [string, string]
    assert.equal(lowestOf(traded), await lowestRunningQuantity(db(), userId, accountId, assetId), line)
  }
  assert.ok([...lowest.values()].some((traded) => lowestOf(traded).startsWith('-')))
})

/** 30 assets on three accounts, and five years of closes: with a whole history, a late one, or none. */
async function drawPortfolio(userId: string, draw: Draw) {
  const sql = db()
  const accounts = await insertAccounts(userId, draw, 3)
  const closes: { asset_id: string; quoted_on: string; price: string }[] = []
  const typed: typeof closes = []
  const assets: DrawnAsset[] = []
  for (let n = 0; n < 30; n++) {
    const asset = await insertAsset(
      userId,
      draw,
      n,
      n % 10 === 9 ? 'never' : n % 5 === 4 ? 'by hand' : 'quoted',
    )
    assets.push(asset)
    const close = (on: number) => ({
      asset_id: asset.id,
      quoted_on: dayAt(on),
      price: priceText(asset.worth * draw.spread(0.2, 5)),
    })
    // One asset typed by hand in three has no history: its own price is all there is.
    if (n % 10 === 4 && n !== 4) typed.push(close(draw.below(900)), close(900 + draw.below(900)))
    if (n % 5 === 4) continue
    // From the start, from the middle, or from after the last day compared.
    const from = n % 7 === 1 ? 900 : n === 13 ? FIVE_YEARS + 5 : 0
    for (let on = from; on < FIVE_YEARS + 20; on++) if (on % 7 < 5) closes.push(close(on))
  }
  await sql`
    insert into market.instrument_price (instrument_id, quoted_on, price)
    select a.instrument_id, c.quoted_on, c.price
    from jsonb_to_recordset(${JSON.stringify(closes)}::text::jsonb)
      as c(asset_id uuid, quoted_on date, price numeric)
    join asset a on a.id = c.asset_id
  `
  await sql`
    insert into asset_price (asset_id, quoted_on, price)
    select * from jsonb_to_recordset(${JSON.stringify(typed)}::text::jsonb)
      as c(asset_id uuid, quoted_on date, price numeric)
  `
  const lines = accounts.flatMap((account, a) =>
    assets.map((asset, n) => drawLine(draw, account, asset, 1 + ((a + n) % 12))),
  )
  await insertOperations(userId, draw, lines)
  return accounts
}

/** As the module expects them: the history of the instrument or of the asset, else the price typed by hand. */
async function closesOf(userId: string): Promise<Map<string, Closes>> {
  const rows = await db()<{ assetId: string; quotedOn: CalendarDate; price: string }[]>`
    select a.id as asset_id, p.quoted_on, p.price
    from asset a join market.instrument_price p on p.instrument_id = a.instrument_id
    where a.user_id = ${userId}
    union all
    select a.id, p.quoted_on, p.price from asset a join asset_price p on p.asset_id = a.id
    where a.user_id = ${userId}
    union all
    select a.id, a.manual_priced_on, a.manual_price from asset a
    where a.user_id = ${userId} and a.manual_price is not null
      and not exists (select from asset_price p where p.asset_id = a.id)
    order by asset_id, quoted_on
  `
  return new Map(
    [...Map.groupBy(rows, ({ assetId }) => assetId)].map(([assetId, closes]) => [
      assetId,
      { days: closes.map(({ quotedOn }) => quotedOn), prices: closes.map(({ price }) => price) },
    ]),
  )
}

test('a portfolio is worth the same every day of a year and of five, and its history says the same', async () => {
  const userId = await seedUser()
  await drawPortfolio(userId, drawing(6))
  const [trades, closes] = [await tradesOf(userId), await closesOf(userId)]
  assert.ok(trades.length > 500)

  // The five years start before the first operation.
  for (const [from, to] of [
    ['2025-01-01', '2025-12-31'],
    ['2020-12-20', '2025-12-31'],
  ] as const) {
    const series = await valuationSeries(db(), userId, from, to)
    const worth = worthByDay(trades, closes, { from: day(from), to: day(to) })
    assert.deepEqual(
      worth.map((holdings, n) => [series[n]?.day, holdings]),
      series.map(({ day: on, holdings }) => [on, holdings]),
    )
    assert.equal(worth.length, from === '2025-01-01' ? 365 : 1838)
    assert.ok(new Set(worth).size > 200)

    const history = await today.valuationHistory(userId, from, to)
    assert.ok(history)
    const days = series.filter(({ day: on }) => on >= history.from).map(valuationDay)
    assert.deepEqual(asNumbers(historyOf(days)), history)
  }
})

/** Cents as whole numbers: the texts of the SQL add up without losing one. */
function valuationDay({ day: on, cash, holdings, contributions }: ValuationPoint) {
  const cents = (amount: string) => Math.round(Number(amount) * 100)
  const value = cents(cash) + cents(holdings)
  return {
    day: day(on),
    value: (value / 100).toFixed(2),
    holdings: (cents(holdings) / 100).toFixed(2),
    contributions,
    performance: ((value - cents(contributions)) / 100).toFixed(2),
  }
}

/** Today a history gives its amounts as numbers. */
function asNumbers({ start, end, high, low, milestones, ...window }: ReturnType<typeof historyOf>) {
  const read = ({ day: on, value, contributions, performance }: typeof start) => ({
    day: on,
    value: Number(value),
    contributions: Number(contributions),
    performance: Number(performance),
  })
  return {
    ...window,
    start: read(start),
    end: read(end),
    high: read(high),
    low: read(low),
    milestones: milestones.map(read),
  }
}

test('the masses have the same order and the same totals', async () => {
  const userId = await seedUser()
  const accounts = await drawPortfolio(userId, drawing(7))
  for (const accountId of accounts) {
    const held = (await positions(db(), userId, accountId)).map((line) => ({ ...line, accountId }))
    const masses = massesOf(held)
    assert.deepEqual(masses, today.byNature(held))
    assert.ok(masses.length > 3)
  }
})

test('the natures, the orders of the lists and their defaults are those of today', () => {
  const natures: (AssetNature | null)[] = [null, 'equity', 'fund', 'crypto', 'bond', 'real_estate', 'other']
  for (const kind of [null, ...INSTRUMENT_KINDS])
    for (const declared of natures) assert.equal(natureOf(kind, declared), natureToday(kind, declared))
  assert.deepEqual(OPERATION_SORTS, today.OPERATION_SORTS)
  assert.deepEqual(DEFAULT_OPERATION_SORT, today.DEFAULT_OPERATION_SORT)
  assert.deepEqual(POSITION_SORTS, today.POSITION_SORTS)
  assert.deepEqual(DEFAULT_POSITION_SORT, today.DEFAULT_POSITION_SORT)
})

test('the one gap allowed: a cost of exactly half a cent after a third, which the SQL cuts short', async () => {
  const userId = await seedUser()
  const draw = drawing(9)
  const [account] = await insertAccounts(userId, draw, 1)
  const asset = await insertAsset(userId, draw, 0, 'never')
  const line = ([type, quantity, amount]: readonly [string, string, string], n: number) => ({
    id: draw.uuid(),
    account_id: account!,
    asset_id: asset.id,
    type,
    quantity,
    amount,
    operated_on: dayAt(n),
    recorded: n,
  })
  // 0.09 for 6, half of it sold, then two thirds of what is left: 0.015 exactly. Two thirds have no
  // end, Postgres cuts them at twenty decimals, and what it keeps is a hair under the half-cent.
  await insertOperations(userId, draw, [
    (
      [
        ['buy', '6', '0.09'],
        ['sell', '3', '1'],
        ['sell', '2', '1'],
      ] as const
    ).map(line),
  ])
  const costs = (held: readonly Holding[]) => held.map(({ costBasis }) => costBasis)
  assert.deepEqual(costs(await holdingsToday(userId, [account!])), ['0.01'])
  assert.deepEqual(costs(holdingsOf(await tradesOf(userId), new Map(), END)), ['0.02'])
})
