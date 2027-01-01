import { amountOf, currency, type Money, money, proportion, round } from '@abacus/kernel'

/** Every amount here is kept to the cent: a share follows the currency of its commitment, but is never converted. */
const CENTS = currency('EUR')

export const NOTHING = money('0', CENTS)

/** An amount as the database gives it, or as a number was written out. */
export const read = (amount: string): Money => money(amount, CENTS)

/** An amount in whole cents: what another one is multiplied or divided by, since a proportion takes whole numbers. */
export function wholeCents(amount: Money): number {
  return Number(amountOf(proportion(round(amount), 100, 1)))
}
