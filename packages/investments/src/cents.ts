import { amountOf, currency, type Money, money, quantity, round } from '@abacus/kernel'

/** Everything here is in euros: an operation is recorded in them, and a price is converted before it is stored. */
const EUROS = currency('EUR')

export const NOTHING = money('0', EUROS)
export const NONE = quantity('0')

/** An amount or a price as the database gives it. */
export const read = (amount: string): Money => money(amount, EUROS)

/** To the cent, rounded there and nowhere before. */
export const toCents = (amount: Money): string => amountOf(round(amount))
