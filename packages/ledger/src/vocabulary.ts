/**
 * The closed values of the ledger. Nothing here reaches the database, so a
 * component running in the browser can import it.
 */
export { type CardSchedule, debitDateOf, isValidOn } from './calendar.ts'

/** What an account is for. Only an `investment` one carries operations. */
export const ACCOUNT_BEHAVIORS = ['payment', 'savings', 'investment'] as const
export type AccountBehavior = (typeof ACCOUNT_BEHAVIORS)[number]

/** What a movement is, from its two ends: a transfer runs between two owned accounts. */
export const MOVEMENT_KINDS = ['expense', 'income', 'transfer'] as const
export type MovementKind = (typeof MOVEMENT_KINDS)[number]

/** When the purchases of a card leave the account: one by one, or grouped on a later day. */
export const DEBIT_MODES = ['immediate', 'deferred'] as const
export type DebitMode = (typeof DEBIT_MODES)[number]

/** Where a scheduled day goes when it falls on a weekend. */
export const DAY_SHIFTS = ['none', 'previous', 'next'] as const
export type DayShift = (typeof DAY_SHIFTS)[number]
