import * as market from '@abacus/market'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'

/** One place an instrument is quoted: what the search answers with too, for the one it retained. */
export const venueOutput = z.object({
  reference: z.string(),
  venue: z.string().nullable(),
  price: z.object({ amount: z.string(), currency: z.string() }).nullable(),
  /** Beside the price: it is known of a coin whose price is missing. */
  currency: z.string().nullable(),
  available: z.boolean(),
})
export type InstrumentVenue = z.output<typeof venueOutput>

/** The price with its currency, from the two the market gives apart. */
export const priceOf = ({ price, currency }: market.InstrumentVenue): InstrumentVenue['price'] =>
  price === null || currency === null ? null : { amount: price, currency }

/**
 * Every venue of a fund, named exactly as the search names it. Asks a source
 * over the network. Reserved to a signed-in person, though nothing here is
 * theirs: open to anyone, this deployment would relay their calls to Yahoo.
 */
export const instrumentVenues = defineEntry({
  name: 'instrument.venues',
  kind: 'query',
  access: 'owner',
  input: z.object({ fund: z.string().max(200) }),
  output: z.array(venueOutput),
  async run(_, { fund }) {
    if (fund.trim().length < 2) return []
    return (await market.listVenues(fund)).map((venue) => ({ ...venue, price: priceOf(venue) }))
  },
})
