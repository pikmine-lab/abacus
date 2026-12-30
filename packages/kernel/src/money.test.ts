import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  abs,
  add,
  amountOf,
  type CalendarDate,
  type Currency,
  compare,
  convert,
  currency,
  currencyOf,
  decimalText,
  type Money,
  money,
  proportion,
  type Rate,
  round,
  split,
  subtract,
  sum,
} from './index.ts'

const EUR = currency('EUR')
const USD = currency('USD')
const JPY = currency('JPY')
const KWD = currency('KWD')

const eur = (amount: string) => money(amount, EUR)
const rate = (value: string, from: Currency = USD, to: Currency = EUR): Rate => ({
  from,
  to,
  value,
  on: '2026-12-29' as CalendarDate,
})

test('a currency is a three-letter code, kept in upper case', () => {
  assert.equal(currency('usd'), 'USD')
  assert.equal(currency('USD'), 'USD')
  // The last one is three letters only once in upper case: ß becomes SS.
  for (const raw of ['', 'EU', 'EURO', 'E1R', ' EUR', '€', 'eß'])
    assert.throws(() => currency(raw), RangeError, raw)
})

test('an amount is a plain decimal number, and nothing else', () => {
  for (const raw of [
    '',
    ' 1',
    '1 ',
    '1,5',
    '.5',
    '5.',
    '+1',
    '1e3',
    '0x1f',
    '1_000',
    'NaN',
    'Infinity',
    '--1',
  ])
    assert.throws(() => eur(raw), RangeError, raw)
})

test('an amount reads back exactly, completed to the decimals of its currency and never cut', () => {
  assert.equal(amountOf(eur('12')), '12.00')
  assert.equal(amountOf(eur('12.5')), '12.50')
  assert.equal(amountOf(eur('-0.1')), '-0.10')
  assert.equal(amountOf(eur('12.34567')), '12.34567')
  assert.equal(amountOf(eur('123456789012345678901234567890.12')), '123456789012345678901234567890.12')
  assert.equal(amountOf(eur('0.00000001')), '0.00000001')
  assert.equal(amountOf(eur('-0.00')), '0.00')
  assert.equal(currencyOf(eur('12')), 'EUR')
})

test('each currency has its own decimals, as ISO 4217 gives them', () => {
  assert.equal(amountOf(money('1200.00', JPY)), '1200')
  assert.equal(amountOf(money('1.5', KWD)), '1.500')
  assert.equal(amountOf(money('1.5', currency('CLF'))), '1.5000')
  // Two decimals in ISO 4217, none in the data Intl reads: rounding would lose real cents.
  for (const code of ['HUF', 'COP', 'PKR', 'IDR'])
    assert.equal(amountOf(round(money('1234.56', currency(code)))), '1234.56')
})

test('rounding goes to the nearest, the half away from zero, as Postgres does', () => {
  // Each expected value is what Postgres 16 answers to round(amount::numeric, decimals).
  for (const [code, amount, expected] of [
    [EUR, '0.125', '0.13'],
    [EUR, '-0.125', '-0.13'],
    [EUR, '0.135', '0.14'],
    [EUR, '0.145', '0.15'],
    [EUR, '1.005', '1.01'],
    [EUR, '-1.005', '-1.01'],
    [EUR, '8.325', '8.33'],
    [EUR, '0.004999', '0.00'],
    [EUR, '-0.001', '0.00'],
    [EUR, '-0.005', '-0.01'],
    [EUR, '999999999.995', '1000000000.00'],
    [JPY, '0.5', '1'],
    [JPY, '-0.5', '-1'],
    [JPY, '2.5', '3'],
    [JPY, '-2.5', '-3'],
    [JPY, '2.4999', '2'],
    [KWD, '0.0005', '0.001'],
    [KWD, '-0.0005', '-0.001'],
    [KWD, '1.2345', '1.235'],
  ] as const)
    assert.equal(amountOf(round(money(amount, code))), expected, `${amount} ${code}`)
})

test('a difference is exact, and keeps its currency', () => {
  assert.equal(amountOf(subtract(eur('0.3'), eur('0.1'))), '0.20')
  assert.equal(amountOf(subtract(eur('10'), eur('12.34'))), '-2.34')
  assert.equal(
    amountOf(subtract(eur('100000000000000000000'), eur('0.00000001'))),
    '99999999999999999999.99999999',
  )
  assert.equal(currencyOf(subtract(money('3', USD), money('1', USD))), 'USD')
})

test('the absolute value drops the sign and nothing else', () => {
  assert.equal(amountOf(abs(eur('-12.345'))), '12.345')
  assert.equal(amountOf(abs(eur('12.345'))), '12.345')
  assert.equal(currencyOf(abs(money('-1', USD))), 'USD')
})

test('two amounts compare by value, not by the way they are written', () => {
  assert.equal(compare(eur('9'), eur('10')), -1)
  assert.equal(compare(eur('10'), eur('9')), 1)
  assert.equal(compare(eur('-10'), eur('-9')), -1)
  assert.equal(compare(eur('10'), eur('10.00')), 0)
  assert.equal(compare(eur('-0.00'), eur('0')), 0)
})

test('two currencies neither subtract nor compare', () => {
  assert.throws(() => subtract(eur('1'), money('1', USD)), RangeError)
  assert.throws(() => compare(eur('1'), money('1', USD)), RangeError)
})

test('a conversion multiplies by its rate without rounding, whatever the number of digits', () => {
  // Postgres 16 answers the same products.
  const converted = convert(money('19.99', USD), rate('0.8547008547'))
  assert.equal(amountOf(converted), '17.085470085453')
  assert.equal(currencyOf(converted), 'EUR')
  assert.equal(amountOf(round(converted)), '17.09')
  assert.equal(
    amountOf(convert(money('1234567890.12', USD), rate('1.2345678901234567'))),
    '1524157875.319615924440177804',
  )
  // 1.005 has no exact floating-point form: computed on numbers, it would round down.
  assert.equal(amountOf(round(convert(money('1', USD), rate('1.005')))), '1.01')
  assert.equal(amountOf(round(convert(money('10', EUR), rate('163.25', EUR, JPY)))), '1633')
})

test('a rate converts from its own currency only, and is a plain decimal number', () => {
  assert.throws(() => convert(eur('1'), rate('0.85')), RangeError)
  assert.throws(() => convert(money('1', USD), rate('0,85')), RangeError)
})

test('a number is written in plain decimals, never with an exponent', () => {
  for (const [value, text] of [
    [12.5, '12.5'],
    [-12, '-12'],
    [0, '0'],
    [-0, '0'],
    [0.0000001, '0.0000001'],
    [-1.5e-9, '-0.0000000015'],
    [1e21, '1000000000000000000000'],
    // What the number holds, not what was meant: rounding it is a separate decision.
    [0.1 + 0.2, '0.30000000000000004'],
    // Not refused here: no field takes these texts, so the entry refuses them as any other input.
    [Number.NaN, 'NaN'],
    [Number.NEGATIVE_INFINITY, '-Infinity'],
  ] as const)
    assert.equal(decimalText(value), text)
  assert.equal(amountOf(eur(decimalText(0.0000001))), '0.0000001')
})

test('an amount refuses to be read as a number or a text', () => {
  // The compiler lets these through on two objects; the answer would be silently wrong.
  assert.throws(() => eur('9') < eur('10'), TypeError)
  assert.throws(() => `${eur('9')}`, TypeError)
  assert.throws(() => Number(eur('9')), TypeError)
})

test('an addition and a sum are exact, and keep their currency', () => {
  assert.equal(amountOf(add(eur('0.1'), eur('0.2'))), '0.30')
  assert.equal(amountOf(add(eur('10'), eur('-12.34'))), '-2.34')
  assert.equal(
    amountOf(add(eur('99999999999999999999.99999999'), eur('0.00000001'))),
    '100000000000000000000.00',
  )
  assert.equal(amountOf(sum([eur('0.1'), eur('0.2'), eur('-0.05')], EUR)), '0.25')
  assert.equal(amountOf(sum([eur('12.345')], EUR)), '12.345')
  assert.equal(currencyOf(sum([money('3', USD), money('1', USD)], USD)), 'USD')
})

test('the sum of nothing is zero, in the currency asked for', () => {
  assert.equal(amountOf(sum([], EUR)), '0.00')
  assert.equal(amountOf(sum([], JPY)), '0')
  assert.equal(currencyOf(sum([], USD)), 'USD')
})

test('two currencies neither add nor sum', () => {
  assert.throws(() => add(eur('1'), money('1', USD)), RangeError)
  assert.throws(() => sum([eur('1'), money('1', USD)], EUR), RangeError)
  assert.throws(() => sum([money('1', USD)], EUR), RangeError)
})

test('a proportion is rounded once, to the decimals of its currency, the half away from zero', () => {
  for (const [code, amount, numerator, denominator, expected] of [
    [EUR, '3.65', 1, 12, '0.30'],
    [EUR, '0.06', 1, 12, '0.01'],
    [EUR, '-0.06', 1, 12, '-0.01'],
    [EUR, '0.06', -1, 12, '-0.01'],
    [EUR, '0.06', 1, -12, '-0.01'],
    [EUR, '-0.06', 1, -12, '0.01'],
    [EUR, '0.05', 1, 12, '0.00'],
    [EUR, '10', 52, 12, '43.33'],
    [EUR, '100', 1, 3, '33.33'],
    [EUR, '100', 2, 3, '66.67'],
    // Rounded before the multiplication, a twelfth of a cent would be lost each time.
    [EUR, '0.01', 1200, 12, '1.00'],
    // Just under the half, further than a cut to twenty digits would see.
    [EUR, '0.059999999999999999999999999999', 1, 12, '0.00'],
    [EUR, '123456789012345678901234567890.12', 1, 1, '123456789012345678901234567890.12'],
    [EUR, '12', 0, 12, '0.00'],
    [JPY, '1000', 1, 3, '333'],
    [JPY, '1', 1, 2, '1'],
    [KWD, '1', 1, 3, '0.333'],
  ] as const)
    assert.equal(
      amountOf(proportion(money(amount, code), numerator, denominator)),
      expected,
      `${amount} ${code} × ${numerator} ÷ ${denominator}`,
    )
  assert.equal(currencyOf(proportion(money('1', USD), 1, 2)), 'USD')
})

test('a proportion is one of two whole numbers, and never over zero', () => {
  for (const [numerator, denominator] of [
    [1, 0],
    [1.5, 12],
    [1, 0.5],
    [Number.NaN, 1],
    [1, Number.POSITIVE_INFINITY],
    // Past this, a number no longer says which whole number was meant.
    [2 ** 53, 1],
  ] as const)
    assert.throws(() => proportion(eur('1'), numerator, denominator), RangeError)
})

test('a split is cut to the cent and loses none, the rest falling on the last part', () => {
  for (const [code, amount, parts, expected] of [
    [EUR, '1000', 3, ['333.33', '333.33', '333.34']],
    [EUR, '0.01', 2, ['0.00', '0.01']],
    [EUR, '42.50', 1, ['42.50']],
    [EUR, '100', 4, ['25.00', '25.00', '25.00', '25.00']],
    [EUR, '-1000', 3, ['-333.34', '-333.34', '-333.32']],
    // To the cent whatever the currency, as plans are cut today.
    [JPY, '1000', 3, ['333.33', '333.33', '333.34']],
    [KWD, '1', 3, ['0.330', '0.330', '0.340']],
    // What is finer than a cent is not lost either.
    [KWD, '1.005', 2, ['0.500', '0.505']],
  ] as const)
    assert.deepEqual(
      split(money(amount, code), parts).map(amountOf),
      expected.map((part) => amountOf(money(part, code))),
      `${amount} ${code} in ${parts}`,
    )
})

test('a split has a whole, positive number of parts', () => {
  for (const parts of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
    assert.throws(() => split(eur('1'), parts), RangeError)
})

// Checked by the compiler, never run: an amount enters no arithmetic, and its currency is a parsed one.
void ((a: Money, b: Money) => [
  // @ts-expect-error amounts do not add with an operator
  a + b,
  // @ts-expect-error nor subtract
  a - b,
  // @ts-expect-error a bare number is not an amount
  subtract(a, 1),
  // @ts-expect-error an amount is given as a text, never as a floating-point number
  money(12.5, EUR),
  // @ts-expect-error a text is not a currency until parsed
  money('12.5', 'EUR'),
])
