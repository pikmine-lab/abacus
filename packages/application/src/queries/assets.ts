import { listAssets } from '@abacus/investments'
import * as z from 'zod'
import { amountOutput, dayOutput } from '../account-output.ts'
import { defineEntry } from '../entry.ts'
import { ASSET_NATURES, PRICE_SOURCES } from '../vocabulary.ts'

const assetRead = z.object({
  id: z.string(),
  name: z.string(),
  /** As its source types it, or as the person said: an asset always has one. */
  nature: z.enum(ASSET_NATURES),
  /** Whether some account has some of it today; false for one that is only followed. */
  held: z.boolean(),
  /** What quotes it. Null for what no source does, which is priced by hand. */
  instrument: z
    .object({
      priceSource: z.enum(PRICE_SOURCES),
      /** What its source knows it by. */
      priceSourceRef: z.string(),
      /** Its official name, which is not the one the person gave it. */
      name: z.string(),
      isin: z.string().nullable(),
    })
    .nullable(),
  /** The last known one of one unit, with eight decimals. Null when there is none. */
  price: amountOutput.nullable(),
  /** The price shown of what no source quotes, and its day. Null on a quoted asset, or before one was typed. */
  manual: z.object({ price: amountOutput, on: dayOutput }).nullable(),
})
export type AssetRead = z.output<typeof assetRead>

const euros = (amount: string) => ({ amount, currency: 'EUR' })

/**
 * Everything a person holds or follows, by name, with the last price stored: nothing
 * here asks a source. `portfolio` brings the prices up to date; to show them fresh, read
 * it before this.
 */
export const assets = defineEntry({
  name: 'assets',
  kind: 'query',
  access: 'owner',
  input: z.object({}),
  output: z.object({ assets: z.array(assetRead) }),
  async run({ sql, context: { userId, today } }) {
    const listed = await listAssets(sql, userId, today)
    return {
      assets: listed.map(({ id, name, mass, held, instrument, price, manualPrice, manualPricedOn }) => ({
        id,
        name,
        nature: mass,
        held,
        instrument,
        price: price === null ? null : euros(price),
        manual:
          manualPrice === null || manualPricedOn === null
            ? null
            : { price: euros(manualPrice), on: manualPricedOn },
      })),
    }
  },
})
