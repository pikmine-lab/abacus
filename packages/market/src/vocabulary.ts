/**
 * What is quoted, and by whom. Nothing here reaches the database or the
 * network, so a component running in the browser can import it.
 */

/** What an instrument is. `security` is quoted, its nature not known yet; `currency` is an exchange pair. */
export const INSTRUMENT_KINDS = ['security', 'equity', 'fund', 'crypto', 'currency'] as const
export type InstrumentKind = (typeof INSTRUMENT_KINDS)[number]

/** Where a price comes from. */
export const PRICE_SOURCES = ['yahoo', 'coingecko'] as const
export type PriceSource = (typeof PRICE_SOURCES)[number]
