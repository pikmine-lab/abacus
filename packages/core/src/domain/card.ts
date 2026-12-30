import {
  debitDateOf as debitOf,
  type CardSchedule as LedgerSchedule,
  isValidOn as validOn,
} from '@abacus/ledger/vocabulary'
import type { Card } from './types.ts'

/** A deferred card's schedule, as the card stores it. */
export type CardSchedule = Pick<Card, 'statementDay' | 'statementShift' | 'debitDay' | 'debitShift'>

/** The debit a deferred card's schedule expects for a purchase. */
export function debitDateOf(schedule: CardSchedule, purchasedOn: string): string {
  return debitOf(schedule as LedgerSchedule, purchasedOn as Day)
}

/** Whether a card still works on a day: through the last day of its printed month. */
export function isValidOn(card: Pick<Card, 'expiryMonth'>, on: string): boolean {
  return validOn(card as { expiryMonth: Day }, on as Day)
}

/** A day as the ledger types it; what these screens hold comes from the database or from a day field. */
type Day = Parameters<typeof validOn>[1]
