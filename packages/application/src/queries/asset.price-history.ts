import { assetPrices } from '@abacus/investments'
import * as z from 'zod'
import { amountOutput, dayOutput } from '../account-output.ts'
import { defineEntry } from '../entry.ts'
import { day, id } from '../fields.ts'

/** The most days that end on the latest price: a year, leap day included. */
const MAX_LAST_DAYS = 366

/**
 * The prices known of an asset, oldest first, in euros: the closes of its source, or the
 * prices typed by hand. Those between two days, both included, or those of the last days
 * that end on its latest price, or all of them. A day without a price is absent.
 *
 * Nothing here asks a source. Refuses with `asset_not_found`.
 */
export const assetPriceHistory = defineEntry({
  name: 'asset.price-history',
  kind: 'query',
  access: 'owner',
  input: z
    .object({
      id,
      from: day.optional(),
      to: day.optional(),
      lastDays: z.int().min(1).max(MAX_LAST_DAYS).optional(),
    })
    .refine(({ from, to }) => (from === undefined) === (to === undefined), 'Both from and to, or neither')
    .refine(
      ({ from, lastDays }) => from === undefined || lastDays === undefined,
      'A window, or the last days',
    ),
  /** `price` is that of one unit, with eight decimals. */
  output: z.object({ days: z.array(z.object({ day: dayOutput, price: amountOutput })) }),
  async run({ sql, context: { userId } }, { id, from, to, lastDays }) {
    const window = from && to ? { from, to } : lastDays ? { lastDays } : undefined
    const prices = await assetPrices(sql, userId, id, window)
    return { days: prices.map(({ day, price }) => ({ day, price: { amount: price, currency: 'EUR' } })) }
  },
})
