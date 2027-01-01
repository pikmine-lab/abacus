import { Decimal } from 'decimal.js'
import type { CalendarDate } from './date.ts'

/** An ISO 4217 code, in upper case. */
export type Currency = string & { readonly __brand: 'Currency' }

declare const opaque: unique symbol

/** An exact decimal value and its currency, never a floating-point number. */
export type Money = { readonly [opaque]: 'Money' }

/** What one unit of `from` was worth in `to`, on a day. */
export interface Rate {
  readonly from: Currency
  readonly to: Currency
  readonly value: string
  readonly on: CalendarDate
}

/**
 * The decimals of every currency that does not have two, from ISO 4217 as
 * published on 2026-09-17:
 * https://www.six-group.com/dam/download/financial-information/data-center/iso-currrency/lists/list-one.xml
 * Not read from `Intl`: its data gives none to currencies that have two, the
 * forint among them, and changes with the runtime.
 */
const DECIMALS: ReadonlyMap<string, number> = new Map(
  Object.entries({
    0: 'BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF',
    3: 'BHD IQD JOD KWD LYD OMR TND',
    4: 'CLF UYW',
  }).flatMap(([decimals, codes]) => codes.split(' ').map((code) => [code, Number(decimals)] as const)),
)

const CODE = /^[A-Za-z]{3}$/
const PLAIN_DECIMAL = /^-?\d+(\.\d+)?$/

/** Decimal as this package uses it: by default a product is cut to 20 digits. */
export const Exact = Decimal.clone({ defaults: true, precision: 1e9 })

/** What a Money is inside. */
class Amount {
  readonly value: Decimal
  readonly currency: Currency

  constructor(value: Decimal, currency: Currency) {
    this.value = value
    this.currency = currency
  }

  /** The compiler accepts `a < b` and `${a}` on two objects, and both would answer wrong in silence. */
  [Symbol.toPrimitive](): never {
    throw new TypeError('An amount is neither a number nor a text: use compare or amountOf')
  }
}

export function open(m: Money): Amount {
  return m as unknown as Amount
}

export function seal(value: Decimal, currency: Currency): Money {
  return new Amount(value, currency) as unknown as Money
}

/** Decimal alone also takes exponents, hexadecimal, NaN and Infinity. */
export function parseDecimal(raw: string): Decimal {
  if (!PLAIN_DECIMAL.test(raw)) throw new RangeError('Not a plain decimal number')
  return new Exact(raw)
}

function decimalsOf(currency: Currency): number {
  return DECIMALS.get(currency) ?? 2
}

function refuseTwoCurrencies(a: Currency, b: Currency): void {
  if (a !== b) throw new RangeError(`${a} and ${b} do not mix without a conversion`)
}

/**
 * The currency of a code, whatever its case. Its shape alone is checked:
 * whether a code may be declared is the rule of whoever receives it, and one
 * that left ISO 4217 still names the amounts declared while it was there.
 */
export function currency(code: string): Currency {
  if (!CODE.test(code)) throw new RangeError('Not a three-letter currency code')
  return code.toUpperCase() as Currency
}

/**
 * A number as the text an amount is read from, without the exponent JavaScript
 * writes below 0.000001. Exact: a number that already lost its cents shows it.
 */
export function decimalText(value: number): string {
  return new Exact(value).toFixed()
}

/** An amount from its text, as the database gives it: `-12.34`. */
export function money(amount: string, currency: Currency): Money {
  return seal(parseDecimal(amount), currency)
}

/** The exact value, completed to the decimals of its currency and never cut: `round` first to have no more. */
export function amountOf(m: Money): string {
  const { value, currency } = open(m)
  return value.toFixed(Math.max(decimalsOf(currency), value.decimalPlaces()))
}

export function currencyOf(m: Money): Currency {
  return open(m).currency
}

/** To the decimals of its currency, the half going away from zero, as Postgres rounds a `numeric`. */
export function round(m: Money): Money {
  const { value, currency } = open(m)
  return seal(value.toDecimalPlaces(decimalsOf(currency), Decimal.ROUND_HALF_UP), currency)
}

export function add(a: Money, b: Money): Money {
  const [to, added] = [open(a), open(b)]
  refuseTwoCurrencies(to.currency, added.currency)
  return seal(to.value.plus(added.value), to.currency)
}

/** The currency is asked for: a list may be empty, and nothing is still an amount of something. */
export function sum(amounts: readonly Money[], currency: Currency): Money {
  return amounts.reduce(add, seal(new Exact(0), currency))
}

export function subtract(a: Money, b: Money): Money {
  const [from, taken] = [open(a), open(b)]
  refuseTwoCurrencies(from.currency, taken.currency)
  return seal(from.value.minus(taken.value), from.currency)
}

/**
 * `m × numerator ÷ denominator`, rounded once to the decimals of its currency, the
 * half going away from zero. The quotient is never written out: a twelfth has no
 * end, and `Exact` would look for one over a thousand million digits.
 */
export function proportion(m: Money, numerator: number, denominator: number): Money {
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) || denominator === 0)
    throw new RangeError('A proportion is one whole number over another, never over zero')
  const { value, currency } = open(m)
  const decimals = decimalsOf(currency)
  // In units of the last decimal, so that the whole part of the quotient is what is kept.
  const product = value.times(numerator).times(`1e${decimals}`)
  const divisor = Math.abs(denominator)
  let units = product.abs().divToInt(divisor)
  if (product.abs().minus(units.times(divisor)).times(2).gte(divisor)) units = units.plus(1)
  const negative = product.isNegative() !== denominator < 0
  return seal((negative ? units.negated() : units).times(`1e-${decimals}`), currency)
}

/**
 * `parts` amounts that add up to `m` exactly: all but the last are the same whole
 * number of cents, whatever the currency, and the last one carries what is left.
 */
export function split(m: Money, parts: number): Money[] {
  if (!Number.isSafeInteger(parts) || parts < 1)
    throw new RangeError('An amount splits into a whole, positive number of parts')
  const { value, currency } = open(m)
  const cents = value.times(100)
  let each = cents.divToInt(parts)
  // Cut downwards below zero too, not towards it.
  if (each.times(parts).gt(cents)) each = each.minus(1)
  const share = each.times('0.01')
  const last = value.minus(share.times(parts - 1))
  return Array.from({ length: parts }, (_, i) => seal(i === parts - 1 ? last : share, currency))
}

export function abs(m: Money): Money {
  const { value, currency } = open(m)
  return seal(value.abs(), currency)
}

export function compare(a: Money, b: Money): -1 | 0 | 1 {
  const [left, right] = [open(a), open(b)]
  refuseTwoCurrencies(left.currency, right.currency)
  return left.value.comparedTo(right.value) as -1 | 0 | 1
}

/** The amount in the other currency of the rate, exact: rounding it is a separate decision. */
export function convert(m: Money, rate: Rate): Money {
  const { value, currency } = open(m)
  refuseTwoCurrencies(currency, rate.from)
  return seal(value.times(parseDecimal(rate.value)), rate.to)
}
