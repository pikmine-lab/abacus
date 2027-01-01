import { accountEntries } from './entries/accounts.ts'
import { actorEntries } from './entries/actors.ts'
import { claimEntries } from './entries/claims.ts'
import { commitmentReadEntries } from './entries/commitment-reads.ts'
import { commitmentEntries } from './entries/commitments.ts'
import { investmentReadEntries } from './entries/investment-reads.ts'
import { investmentEntries } from './entries/investments.ts'
import { movementEntries } from './entries/movements.ts'
import { occurrenceEntries } from './entries/occurrences.ts'
import { shareEntries } from './entries/shares.ts'
import type { Entry } from './entry.ts'
import { setLanguage } from './gestures/preferences.language.ts'
import { setRankingView } from './gestures/preferences.ranking-view.ts'
import { setReading } from './gestures/preferences.reading.ts'
import { setTimeZone } from './gestures/preferences.time-zone.ts'
import { instrumentVenues } from './queries/instrument.venues.ts'
import { searchInstruments } from './queries/instruments.search.ts'
import { preferences } from './queries/preferences.ts'

/**
 * What a person can do and read, one entry per gesture and per query: the only
 * way in for the web app and the MCP server. The log comes with it, for what
 * an interface does around an entry, and so does what both run when they start.
 */
export type { Preferences } from '@abacus/identity'
export {
  type CalendarDate,
  decimalText,
  logEvent,
  REFUSAL_CODES,
  Refusal,
  type RefusalCode,
  type TimeZone,
} from '@abacus/platform'
export { contextFor } from './context.ts'
export * from './entries/accounts.ts'
export * from './entries/actors.ts'
export * from './entries/claims.ts'
export * from './entries/commitment-reads.ts'
export * from './entries/commitments.ts'
export * from './entries/investment-reads.ts'
export * from './entries/investments.ts'
export * from './entries/movements.ts'
export * from './entries/occurrences.ts'
export * from './entries/shares.ts'
export {
  type Access,
  type Context,
  defineEntry,
  defineGestureAtRates,
  type Entry,
  type Scope,
} from './entry.ts'
export type { Amount } from './fields.ts'
export { catchUp } from './maintenance/payments.ts'
export type { InstrumentVenue } from './queries/instrument.venues.ts'
export type { InstrumentHit } from './queries/instruments.search.ts'
export {
  instrumentVenues,
  preferences,
  searchInstruments,
  setLanguage,
  setRankingView,
  setReading,
  setTimeZone,
}

/** Every entry, for the checks that go through all of them: one missing here escapes them. */
export const entries: readonly Entry[] = [
  preferences,
  setReading,
  setRankingView,
  setLanguage,
  setTimeZone,
  searchInstruments,
  instrumentVenues,
  ...accountEntries,
  ...movementEntries,
  ...actorEntries,
  ...commitmentEntries,
  ...occurrenceEntries,
  ...commitmentReadEntries,
  ...shareEntries,
  ...claimEntries,
  ...investmentEntries,
  ...investmentReadEntries,
]
