import { compact, type Executor, Refusal } from '@abacus/platform'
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
  name: string
  symbol?: string | null | undefined
  isin?: string | null | undefined
  currency?: string | undefined
}

/**
 * Finds the shared instrument by its identity, or creates it. Two users holding
 * the same ETF must land on the same row: that is the whole point of the table,
 * and what makes a price read once serve everyone.
 *
 * Refuses with `invalid_input` a kind or a source that does not exist: both are
 * checked here because an interface may hand over what a form held.
 */
export async function upsertInstrument(tx: Executor, row: NewInstrument): Promise<Instrument> {
  if (!INSTRUMENT_KINDS.includes(row.kind)) throw new Refusal('invalid_input', 'Unknown instrument kind')
  if (!PRICE_SOURCES.includes(row.priceSource)) throw new Refusal('invalid_input', 'Unknown price source')
  const [instrument] = await tx<[Instrument]>`
    insert into market.instrument ${tx(compact(row))}
    on conflict (price_source, price_source_ref) do update
      -- Touch nothing: the first declaration wins, so a second user holding it
      -- cannot rename or reclassify what others already read.
      set price_source_ref = instrument.price_source_ref
    returning id, kind, price_source, price_source_ref, name, symbol, isin, currency
  `
  return instrument
}

/** The instruments behind these ids, in no order; an unknown id is left out. */
export async function instruments(sql: Executor, ids: readonly string[]): Promise<Instrument[]> {
  if (ids.length === 0) return []
  return await sql<Instrument[]>`
    select id, kind, price_source, price_source_ref, name, symbol, isin, currency
    from market.instrument where id in ${sql([...ids])}
  `
}
