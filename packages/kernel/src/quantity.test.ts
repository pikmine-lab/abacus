import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  addQuantities,
  amountOf,
  compareQuantities,
  currency,
  currencyOf,
  money,
  perUnit,
  type Quantity,
  quantity,
  quantityText,
  round,
  shareOf,
  subtractQuantities,
  times,
} from './index.ts'

const EUR = currency('EUR')
const JPY = currency('JPY')
const eur = (amount: string) => money(amount, EUR)
const text = (raw: string) => quantityText(quantity(raw))

test('a quantity is a plain decimal number, and nothing else', () => {
  for (const raw of ['', ' 1', '1,5', '.5', '5.', '+1', '1e3', 'NaN', 'Infinity', '--1'])
    assert.throws(() => quantity(raw), RangeError, raw)
})

test('a quantity is written with eight decimals, the half going away from zero', () => {
  assert.equal(text('10'), '10.00000000')
  assert.equal(text('-0.5'), '-0.50000000')
  // Below 0.000001 JavaScript would write an exponent.
  assert.equal(text('0.00000001'), '0.00000001')
  assert.equal(text('0.000000005'), '0.00000001')
  assert.equal(text('-0.000000005'), '-0.00000001')
  assert.equal(text('0.0000000049'), '0.00000000')
  // Nothing has no sign.
  assert.equal(text('-0.0000000049'), '0.00000000')
  assert.equal(text('123456789012.12345678'), '123456789012.12345678')
})

test('a quantity is not a number: an operator refuses it', () => {
  assert.throws(() => `${quantity('1') as unknown as string}`, TypeError)
  assert.throws(() => (quantity('1') as unknown as number) < 2, TypeError)
})

test('quantities add up and compare exactly', () => {
  const [tenth, fifth] = [quantity('0.1'), quantity('0.2')]
  assert.equal(compareQuantities(addQuantities(tenth, fifth), quantity('0.3')), 0)
  assert.equal(quantityText(subtractQuantities(tenth, fifth)), '-0.10000000')
  assert.equal(compareQuantities(quantity('9'), quantity('10')), -1)
  assert.equal(compareQuantities(quantity('10'), quantity('9')), 1)
  // A hundred million units and the smallest part of one.
  assert.equal(
    quantityText(addQuantities(quantity('100000000'), quantity('0.00000001'))),
    '100000000.00000001',
  )
})

test('a price times a quantity is exact, in the currency of the price', () => {
  assert.equal(amountOf(times(eur('12.34567891'), quantity('0.00000001'))), '0.0000001234567891')
  assert.equal(amountOf(times(eur('33.335'), quantity('3'))), '100.005')
  assert.equal(currencyOf(times(money('150', JPY), quantity('2'))), JPY)
})

test('a share keeps twenty-four decimals, the half going away from zero', () => {
  const share = (amount: string, part: string, whole: string) =>
    amountOf(shareOf(eur(amount), quantity(part), quantity(whole)))
  assert.equal(share('100', '1', '3'), `33.${'3'.repeat(24)}`)
  assert.equal(share('100', '2', '3'), `66.${'6'.repeat(23)}7`)
  assert.equal(share('-100', '2', '3'), `-66.${'6'.repeat(23)}7`)
  assert.equal(share('100', '2', '-3'), `-66.${'6'.repeat(23)}7`)
  assert.equal(share('-100', '2', '-3'), `66.${'6'.repeat(23)}7`)
  assert.equal(share(`0.${'0'.repeat(23)}1`, '1', '2'), `0.${'0'.repeat(23)}1`)
  assert.equal(share(`0.${'0'.repeat(23)}1`, '1', '3'), '0.00')
  assert.equal(share('100', '0', '3'), '0.00')
  assert.equal(currencyOf(shareOf(money('100', JPY), quantity('1'), quantity('3'))), JPY)
})

test('a share taken through a third still falls on the exact half-cent', () => {
  // 0.09 for six: three left cost 0.045, and the last one 0.015.
  const three = shareOf(eur('0.09'), quantity('3'), quantity('6'))
  const one = shareOf(three, quantity('1'), quantity('3'))
  assert.equal(amountOf(one), '0.015')
  assert.equal(amountOf(round(one)), '0.02')
})

test('what one unit cost is written with eight decimals', () => {
  assert.equal(perUnit(eur('1000'), quantity('3')), '333.33333333')
  assert.equal(perUnit(eur('2000'), quantity('3')), '666.66666667')
  assert.equal(perUnit(eur('0.00000001'), quantity('2')), '0.00000001')
  assert.equal(perUnit(eur('-1'), quantity('8')), '-0.12500000')
  assert.equal(perUnit(eur('0.01'), quantity('1000000')), '0.00000001')
  assert.equal(perUnit(eur('-0.001'), quantity('1000000')), '0.00000000')
})

test('nothing is divided by a quantity of zero', () => {
  const none: Quantity = quantity('0.00000000')
  assert.throws(() => shareOf(eur('1'), quantity('1'), none), RangeError)
  assert.throws(() => perUnit(eur('1'), none), RangeError)
})
