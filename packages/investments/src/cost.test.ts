import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { holdingsOf, inOrder, lowestOf, type Trade, totalOf } from './cost.ts'

const day = (text: string) => text as CalendarDate
const END = day('9999-12-31')

let made = 0
/** A trade of one line, recorded after those before it, unless said otherwise. */
function trade(
  type: Trade['type'],
  quantity: string,
  amount: string,
  operatedOn: string,
  more: Partial<Trade> = {},
): Trade {
  made += 1
  const rank = String(made).padStart(6, '0')
  return {
    id: `id-${rank}`,
    accountId: 'account',
    assetId: 'asset',
    type,
    quantity,
    amount,
    operatedOn: day(operatedOn),
    recordedAt: `2026-01-01T00:00:00.${rank}Z`,
    ...more,
  }
}
const buy = (quantity: string, amount: string, on: string, more?: Partial<Trade>) =>
  trade('buy', quantity, amount, on, more)
const sell = (quantity: string, on: string, more?: Partial<Trade>) => trade('sell', quantity, '1', on, more)

/** The only line held in the end, without the account and the asset, valued at `price` when there is one. */
function held(trades: readonly Trade[], price?: string) {
  const [line, ...others] = holdingsOf(trades, new Map(price === undefined ? [] : [['asset', price]]), END)
  assert.ok(line)
  assert.deepEqual(others, [])
  const { accountId: _account, assetId: _asset, ...figures } = line
  return figures
}
const costOf = (trades: readonly Trade[]) => held(trades).costBasis

test('the average cost follows the operations one by one, it is no division of totals', () => {
  // 1000 for 10, half sold: 500 for 5. Then 1000 for 5 more: 1500 for 10.
  const trades = [
    buy('10', '1000.00', '2026-01-05'),
    sell('5', '2026-02-05'),
    buy('5', '1000.00', '2026-03-05'),
  ]
  assert.deepEqual(held(trades), {
    quantity: '10.00000000',
    averageCost: '150.00000000',
    costBasis: '1500.00',
    value: null,
    gain: null,
  })
})

test('a sale keeps the average and takes its share of the cost, whatever it was sold for', () => {
  const trades = [buy('3', '100.00', '2026-01-05'), sell('1', '2026-01-06')]
  const { quantity, averageCost, costBasis } = held(trades)
  assert.deepEqual([quantity, averageCost, costBasis], ['2.00000000', '33.33333333', '66.67'])
})

test('the gain counts from the exact cost, and is rounded once', () => {
  // The two left cost 66.666… and are worth 100.004: 33.337… of gain, where 100.00 - 66.67 is 33.33.
  const { value, gain } = held([buy('3', '100.00', '2026-01-05'), sell('1', '2026-01-06')], '50.002')
  assert.deepEqual([value, gain], ['100.00', '33.34'])
})

test('a loss is a negative gain, and a price of zero is a price', () => {
  const { value, gain } = held([buy('3', '100.00', '2026-01-05')], '0.00000000')
  assert.deepEqual([value, gain], ['0.00', '-100.00'])
})

test('a cost that falls on half a cent after a third goes up', () => {
  // 0.09 for 6, 0.045 for the 3 left, 0.015 for the last one.
  const trades = [buy('6', '0.09', '2026-01-05'), sell('3', '2026-01-06'), sell('2', '2026-01-07')]
  assert.equal(costOf(trades), '0.02')
})

test('selling everything leaves no line, and buying again starts from a new cost', () => {
  const sold = [buy('10', '1000.00', '2026-01-05'), sell('10', '2026-02-05')]
  assert.deepEqual(holdingsOf(sold, new Map(), END), [])
  assert.equal(costOf([...sold, buy('2', '500.00', '2026-03-05')]), '500.00')
})

test('selling more than is held leaves no cost either, and what is bought next carries its own', () => {
  // 5 bought, 8 sold: 3 short. 10 more for 2000 leave 7, and all of the 2000.
  const trades = [
    buy('5', '500.00', '2026-01-05'),
    sell('8', '2026-02-05'),
    buy('10', '2000.00', '2026-03-05'),
  ]
  const { quantity, averageCost, costBasis } = held(trades)
  assert.deepEqual([quantity, averageCost, costBasis], ['7.00000000', '285.71428571', '2000.00'])
  // The same when the sale comes first.
  assert.equal(held([sell('3', '2026-01-05'), buy('10', '2000.00', '2026-03-05')]).quantity, '7.00000000')
  // Still short in the end: nothing is held.
  assert.deepEqual(
    holdingsOf([buy('5', '500.00', '2026-01-05'), sell('8', '2026-02-05')], new Map(), END),
    [],
  )
})

test('an asset split recorded as a purchase of one cent keeps its cost, over more units', () => {
  const trades = [buy('10', '1000.00', '2026-01-05'), buy('90', '0.01', '2026-02-05')]
  const { quantity, averageCost, costBasis } = held(trades)
  assert.deepEqual([quantity, averageCost, costBasis], ['100.00000000', '10.00010000', '1000.01'])
})

test('the same asset on two accounts makes two lines, each with its own cost', () => {
  const trades = [
    buy('1', '100.00', '2026-01-05', { accountId: 'one' }),
    buy('1', '300.00', '2026-01-06', { accountId: 'two' }),
    buy('1', '50.00', '2026-01-07', { accountId: 'one', assetId: 'other' }),
    sell('0.5', '2026-01-08', { accountId: 'two' }),
  ]
  const lines = holdingsOf(
    trades,
    new Map([
      ['asset', '200'],
      ['other', '60'],
    ]),
    END,
  )
  assert.deepEqual(
    lines.map(({ accountId, assetId, costBasis, value, gain }) => [
      accountId,
      assetId,
      costBasis,
      value,
      gain,
    ]),
    [
      ['one', 'asset', '100.00', '200.00', '100.00'],
      ['two', 'asset', '150.00', '100.00', '-50.00'],
      ['one', 'other', '50.00', '60.00', '10.00'],
    ],
  )
})

test('only what happened by the day counts, that day included', () => {
  const trades = [buy('10', '1000.00', '2026-01-05'), sell('4', '2026-02-05')]
  const on = (text: string) => holdingsOf(trades, new Map(), day(text)).map(({ quantity }) => quantity)
  assert.deepEqual(on('2026-01-04'), [])
  assert.deepEqual(on('2026-02-04'), ['10.00000000'])
  assert.deepEqual(on('2026-02-05'), ['6.00000000'])
})

test('operations are taken by day, then by creation to the microsecond, then by identifier', () => {
  const at = (id: string, operatedOn: string, recordedAt: string) =>
    buy('1', '1.00', operatedOn, { id, recordedAt })
  const first = at('d', '2026-01-04', '2026-06-01T00:00:00.000000Z')
  const second = at('c', '2026-01-05', '2026-01-01T10:00:00.000001Z')
  const third = at('a', '2026-01-05', '2026-01-01T10:00:00.000002Z')
  const fourth = at('b', '2026-01-05', '2026-01-01T10:00:00.000002Z')
  const given = [fourth, third, second, first]
  assert.deepEqual(inOrder(given), [first, second, third, fourth])
  // What was given stays as it was.
  assert.deepEqual(given, [fourth, third, second, first])
})

/** Recorded by one batch: nothing but the identifier says which came first. */
const together = (id: string) => ({ id, recordedAt: '2026-01-01T10:00:00.000000Z' })
const order = (trades: readonly Trade[]) =>
  inOrder(trades)
    .map(({ id }) => id)
    .join(' ')

test('recorded together, a purchase comes before the sale that could not go without it', () => {
  const trades = [
    sell('5', '2026-01-05', together('a')),
    buy('10', '1000.00', '2026-01-05', together('b')),
    sell('1', '2026-01-05', together('c')),
    buy('2', '200.00', '2026-01-05', together('d')),
  ]
  // The purchases keep their own order, the sales too.
  assert.equal(order(trades), 'b d a c')
  assert.equal(costOf(trades), '600.00')
  assert.equal(lowestOf(trades), '6.00000000')
  // 3 held do not cover 5 either.
  const three = buy('3', '300.00', '2026-01-04', { id: 'z' })
  assert.equal(order([...trades, three]), 'z b d a c')
})

test('recorded together, a sale that what is held covers stays where it is', () => {
  const ten = buy('10', '1000.00', '2026-01-04', { id: 'z' })
  const sale = (id: string) => sell('5', '2026-01-05', together(id))
  const purchase = (id: string) => buy('5', '1000.00', '2026-01-05', together(id))
  // 500 for the 5 left, and 1000.
  assert.equal(costOf([ten, sale('a'), purchase('b')]), '1500.00')
  // 2000 for 15, a third of them sold.
  assert.equal(costOf([ten, purchase('a'), sale('b')]), '1333.33')
  // Selling the last one is not selling more than is held.
  const all = sell('10', '2026-01-05', together('a'))
  assert.equal(order([ten, all, purchase('b')]), 'z a b')
})

test('recorded together on a line already short, purchases that leave it short move nothing while every sale is covered', () => {
  const trades = [
    sell('5', '2026-01-04', { id: 'z' }),
    buy('2', '200.00', '2026-01-05', together('a')),
    buy('10', '1000.00', '2026-01-05', together('b')),
    sell('4', '2026-01-05', together('c')),
    buy('1', '900.00', '2026-01-05', together('d')),
  ]
  // 1200 for the 7 that are left once the 5 are made up for, 4 of them sold, then 900 more.
  assert.equal(order(trades), 'z a b c d')
  assert.equal(costOf(trades), '1414.29')
})

test('recorded together, purchases that do not cover every sale leave the order as it was given', () => {
  const trades = [
    buy('5', '500.00', '2026-01-04', { id: 'z' }),
    sell('8', '2026-01-05', together('a')),
    buy('2', '200.00', '2026-01-05', together('b')),
  ]
  // 7 do not cover 8 in any order: 3 short, then what is bought next carries its own cost.
  assert.equal(order(trades), 'z a b')
  assert.equal(lowestOf(trades), '-3.00000000')
  assert.equal(costOf([...trades, buy('3', '300.00', '2026-01-06')]), '500.00')
  // One more, and they do.
  assert.equal(order([...trades, buy('1', '100.00', '2026-01-05', together('c'))]), 'z b c a')
})

test('only what was recorded together changes places, line by line', () => {
  // A second later is an order someone gave, even an impossible one.
  const later = [
    sell('5', '2026-01-05', { id: 'a', recordedAt: '2026-01-01T10:00:00.000000Z' }),
    buy('5', '10.00', '2026-01-05', { id: 'b', recordedAt: '2026-01-01T10:00:00.000001Z' }),
  ]
  assert.equal(order(later), 'a b')
  const anotherDay = [sell('5', '2026-01-05', together('a')), buy('5', '10.00', '2026-01-06', together('b'))]
  assert.equal(order(anotherDay), 'a b')
  // What another account or another asset buys covers nothing here.
  const elsewhere = [
    sell('5', '2026-01-05', together('a')),
    buy('5', '10.00', '2026-01-05', { ...together('b'), accountId: 'two' }),
    buy('5', '10.00', '2026-01-05', { ...together('c'), assetId: 'other' }),
  ]
  assert.equal(order(elsewhere), 'a b c')
  // The line that changes takes the places it had, and leaves the other its own.
  const mixed = [...elsewhere, buy('5', '10.00', '2026-01-05', together('d'))]
  assert.equal(order(mixed), 'd b c a')
})

test('the lowest quantity is the lowest a line ever gets to, what it starts from left out', () => {
  assert.equal(lowestOf([]), '0.00000000')
  assert.equal(lowestOf([buy('10', '1.00', '2026-01-05')]), '10.00000000')
  const dip = [
    buy('10', '1.00', '2026-03-05'),
    buy('4', '1.00', '2026-01-05'),
    sell('6.5', '2026-02-05'),
    sell('1', '9998-01-01'),
  ]
  // 4, then -2.5, then 7.5, then 6.5 on a day to come.
  assert.equal(lowestOf(dip), '-2.50000000')
  // Of two lines, each on its own: the 4 of one do not cover the 1 sold on the other.
  const two = [
    buy('4', '1.00', '2026-01-05', { accountId: 'two' }),
    buy('2', '1.00', '2026-01-05'),
    sell('1', '2026-01-06'),
  ]
  assert.equal(lowestOf(two), '1.00000000')
})

test('a total is the exact product, rounded once to the cent', () => {
  assert.equal(totalOf('3', '33.335'), '100.01')
  assert.equal(totalOf('1', '1.005'), '1.01')
  assert.equal(totalOf('0.00000001', '0.01'), '0.00')
  assert.equal(totalOf('12.5', '80'), '1000.00')
})
