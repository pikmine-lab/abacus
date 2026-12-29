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
const Exact = Decimal.clone({ defaults: true, precision: 1e9 })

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

function open(m: Money): Amount {
  return m as unknown as Amount
}

function seal(value: Decimal, currency: Currency): Money {
  return new Amount(value, currency) as unknown as Money
}

/** Decimal alone also takes exponents, hexadecimal, NaN and Infinity. */
function parseDecimal(raw: string): Decimal {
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

export function subtract(a: Money, b: Money): Money {
  const [from, taken] = [open(a), open(b)]
  refuseTwoCurrencies(from.currency, taken.currency)
  return seal(from.value.minus(taken.value), from.currency)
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
