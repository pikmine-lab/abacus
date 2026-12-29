import * as market from '@abacus/market'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { INSTRUMENT_KINDS, PRICE_SOURCES } from '../vocabulary.ts'
import { priceOf, venueOutput } from './instrument.venues.ts'

const hitOutput = venueOutput.extend({
  source: z.enum(PRICE_SOURCES),
  name: z.string(),
  issuer: z.string().nullable(),
  payout: z.enum(['accumulating', 'distributing']).nullable(),
  kind: z.enum(INSTRUMENT_KINDS),
  typeLabel: z.string().nullable(),
  isin: z.string().nullable(),
  otherVenues: z.int(),
})
export type InstrumentHit = z.output<typeof hitOutput>

/**
 * What can be held, by anything a person knows it as. Asks both sources over
 * the network. Reserved to a signed-in person, though nothing here is theirs:
 * open to anyone, this deployment would relay their calls to both sources.
 */
export const searchInstruments = defineEntry({
  name: 'instruments.search',
  kind: 'query',
  access: 'owner',
  input: z.object({ query: z.string().max(200) }),
  output: z.array(hitOutput),
  run: async (_, { query }) =>
    (await market.searchInstruments(query)).map((hit) => ({ ...hit, price: priceOf(hit) })),
})
