import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  abs,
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
  type Rate,
  round,
  subtract,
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
