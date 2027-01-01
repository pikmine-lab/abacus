import { Decimal } from 'decimal.js'
import { type Money, open, parseDecimal, seal } from './money.ts'

declare const opaque: unique symbol

/** How much of something is held: an exact decimal value, never a floating-point number. */
export type Quantity = { readonly [opaque]: 'Quantity' }

/** The decimals a quantity is written with, and the price of one unit. */
const WRITTEN = 8

/**
 * The decimals a share of an amount keeps, far beyond a cent: what follows rounds
 * as the exact value would, unless several shares that have no end lead to
 * exactly half a cent.
 */
const KEPT = 24

/** What a Quantity is inside. */
class Count {
  readonly value: Decimal

  constructor(value: Decimal) {
    this.value = value
  }

  /** As for an amount: the compiler accepts `a < b` on two objects, and it would answer wrong in silence. */
  [Symbol.toPrimitive](): never {
    throw new TypeError('A quantity is neither a number nor a text: use compareQuantities or quantityText')
  }
}

const decimalOf = (q: Quantity): Decimal => (q as unknown as Count).value
const counted = (value: Decimal): Quantity => new Count(value) as unknown as Quantity

/**
 * `a ÷ b`, rounded once, the half going away from zero. The quotient is never
 * written out: a third has no end, and decimal.js would look for one over a
 * thousand million digits.
 */
function quotient(a: Decimal, b: Decimal, decimals: number): Decimal {
  if (b.isZero()) throw new RangeError('Nothing is divided by a quantity of zero')
  // In units of the last decimal, so that the whole part of the quotient is what is kept.
  const [scaled, divisor] = [a.abs().times(`1e${decimals}`), b.abs()]
  let units = scaled.divToInt(divisor)
  if (scaled.minus(units.times(divisor)).times(2).gte(divisor)) units = units.plus(1)
  return (a.isNegative() !== b.isNegative() ? units.negated() : units).times(`1e-${decimals}`)
}

/** A quantity from its text, as the database gives it: `12.50000000`. */
export function quantity(text: string): Quantity {
  return counted(parseDecimal(text))
}

/** With eight decimals, the half going away from zero, as Postgres rounds a `numeric`. */
export function quantityText(q: Quantity): string {
  // Rounded first: written directly, what rounds to nothing would keep its sign.
  return decimalOf(q).toDecimalPlaces(WRITTEN, Decimal.ROUND_HALF_UP).toFixed(WRITTEN)
}

export function addQuantities(a: Quantity, b: Quantity): Quantity {
  return counted(decimalOf(a).plus(decimalOf(b)))
}

export function subtractQuantities(a: Quantity, b: Quantity): Quantity {
  return counted(decimalOf(a).minus(decimalOf(b)))
}

export function compareQuantities(a: Quantity, b: Quantity): -1 | 0 | 1 {
  return decimalOf(a).comparedTo(decimalOf(b)) as -1 | 0 | 1
}

/** What a quantity is worth at the price of one unit, exact: rounding it is a separate decision. */
export function times(price: Money, q: Quantity): Money {
  const { value, currency } = open(price)
  return seal(value.times(decimalOf(q)), currency)
}

/**
 * `m × part ÷ whole`, to twenty-four decimals and not to the cent: it is the
 * cost of what is left, which goes on being added to and shared.
 */
export function shareOf(m: Money, part: Quantity, whole: Quantity): Money {
  const { value, currency } = open(m)
  return seal(quotient(value.times(decimalOf(part)), decimalOf(whole), KEPT), currency)
}

/** What one unit comes to, with eight decimals. */
export function perUnit(m: Money, q: Quantity): string {
  return quotient(open(m).value, decimalOf(q), WRITTEN).toFixed(WRITTEN)
}
