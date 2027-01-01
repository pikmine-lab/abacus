import { compact, type Executor, Refusal } from '@abacus/platform'
import { ISIN } from './search.ts'
import { INSTRUMENT_KINDS, type InstrumentKind, PRICE_SOURCES, type PriceSource } from './vocabulary.ts'

/**
 * A quoted thing: public data, owned by nobody, shared by every user. Its
 * identity is where its price comes from and its reference over there.
 */
export interface Instrument {
  id: string
  kind: InstrumentKind
  priceSource: PriceSource
  priceSourceRef: string
  name: string
  symbol: string | null
  isin: string | null
  currency: string
}

export interface NewInstrument {
  kind: InstrumentKind
  priceSource: PriceSource
  priceSourceRef: string
  /** Read by nobody: an instrument is named by its source. */
  name?: string | undefined
  symbol?: string | null | undefined
  isin?: string | null | undefined
  currency?: string | undefined
}

/**
 * What an instrument is called until its source names it: its reference over
 * there, and the two codes of a pair of currencies, whose reference holds them.
 */
export function nameFromReference(reference: string): string {
  return reference.replace(/^([A-Z]{3})([A-Z]{3})=X$/, '$1/$2')
}

/**
 * An ISIN in capitals and without spaces around it, or null when the text is not
 * one: two letters, nine characters, and a check digit computed on the others
 * (ISO 6166: each letter is read as its number, A for 10 to Z for 35, and the
 * digits obtained follow the Luhn rule).
 */
function wellFormedIsin(text: string | null): string | null {
  const isin = text?.trim().toUpperCase() ?? ''
  if (!ISIN.test(isin)) return null
  const digits = Array.from(isin, (character) => Number.parseInt(character, 36)).join('')
  const sum = Array.from(digits, Number)
    .reverse()
    .reduce((total, digit, place) => {
      const counted = place % 2 === 1 ? digit * 2 : digit
      return total + (counted > 9 ? counted - 9 : counted)
    }, 0)
  return sum % 10 === 0 ? isin : null
}

/** An instrument as it is read: an ISIN stored without the form of one is left out. */
function asRead(row: Instrument): Instrument {
  return { ...row, isin: wellFormedIsin(row.isin) }
}

/**
 * Finds the shared instrument by its identity, or creates it. Two users holding
 * the same ETF must land on the same row: that is the whole point of the table,
 * and what makes a price read once serve everyone.
 *
 * Its name comes from its source, with its price (see `refreshQuotes`): until
 * then, it is called by its reference.
 *
 * A malformed ISIN is not kept, and refuses nothing: the instrument is stored
 * without it.
 *
 * Refuses with `invalid_input` a kind or a source that does not exist: both are
 * checked here because an interface may hand over what a form held.
 */
export async function upsertInstrument(tx: Executor, row: NewInstrument): Promise<Instrument> {
  if (!INSTRUMENT_KINDS.includes(row.kind)) throw new Refusal('invalid_input', 'Unknown instrument kind')
  if (!PRICE_SOURCES.includes(row.priceSource)) throw new Refusal('invalid_input', 'Unknown price source')
  const { kind, priceSource, priceSourceRef, symbol, currency } = row
  const isin = wellFormedIsin(row.isin ?? null)
  const name = nameFromReference(priceSourceRef)
  const values = compact({ kind, priceSource, priceSourceRef, name, symbol, isin, currency })
  const [instrument] = await tx<[Instrument]>`
    insert into market.instrument ${tx(values)}
    on conflict (price_source, price_source_ref) do update
      -- Touch nothing: the first declaration wins, so a second user holding it
      -- cannot reclassify what others already read.
      set price_source_ref = instrument.price_source_ref
    returning id, kind, price_source, price_source_ref, name, symbol, isin, currency
  `
  return asRead(instrument)
}

/** The instruments behind these ids, in no order; an unknown id is left out. */
export async function instruments(sql: Executor, ids: readonly string[]): Promise<Instrument[]> {
  if (ids.length === 0) return []
  const rows = await sql<Instrument[]>`
    select id, kind, price_source, price_source_ref, name, symbol, isin, currency
    from market.instrument where id in ${sql([...ids])}
  `
  return rows.map(asRead)
}
