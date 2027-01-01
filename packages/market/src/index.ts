/**
 * What is quoted: the instruments one can hold, what they were worth on a day,
 * and what a currency was worth in euros. Public data, owned by nobody and
 * shared by everyone: a price read once serves all who hold the thing.
 *
 * - `upsertInstrument` finds or creates what a price source knows, and refuses
 *   a kind or a source that does not exist with `invalid_input`.
 *   `instruments` reads them back by id.
 * - `rateOn` gives the rate a declaration is written at, and refuses a code
 *   that is no foreign currency with `bad_currency`, a day whose rate is
 *   unknown with `no_exchange_rate`. `latestRate` gives the last one stored,
 *   for what is only displayed, and `latestRates` for several currencies at
 *   once. `toEur` converts at either.
 * - `refreshRates` brings the stored rates up to date before a read, and
 *   refuses nothing: when the source is down, the stored rate stands.
 * - `refreshQuotes` brings prices up to date, and refuses nothing: when a
 *   source is down, the stored price stands.
 * - `quotesOf` gives the last stored price of several instruments, `closesOf`
 *   their closes up to a day, and `priceHistory` the closes of one of them. They
 *   refuse nothing: what has no price is absent.
 * - `searchInstruments` and `listVenues` ask the sources what can be held, and
 *   store nothing.
 *
 * `rateOn`, `refreshRates`, `refreshQuotes`, `searchInstruments` and
 * `listVenues` may ask a source over the network, so they are never called
 * inside a transaction. This module is the only one that goes out.
 *
 * Every stored price is in euros, whatever its venue quotes in. A price or a
 * rate may always be missing, and a caller has to survive it: the sources are
 * public and promise nothing.
 */
export type { Rate } from '@abacus/kernel'
export { type Instrument, instruments, type NewInstrument, upsertInstrument } from './instruments.ts'
export { refreshQuotes } from './quotes.ts'
export { latestRate, latestRates, rateOn, refreshRates, toEur } from './rates.ts'
export { closesOf, priceHistory, quotesOf } from './reads.ts'
export { type InstrumentHit, type InstrumentVenue, listVenues, searchInstruments } from './search.ts'
export type { Fetcher, HistoricalPrice, HistoryFetcher, Quote } from './sources.ts'
export {
  INSTRUMENT_KINDS,
  type InstrumentKind,
  PRICE_SOURCES,
  type PriceSource,
} from './vocabulary.ts'
