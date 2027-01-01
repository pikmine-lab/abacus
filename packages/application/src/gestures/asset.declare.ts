import * as investments from '@abacus/investments'
import { upsertInstrument } from '@abacus/market'
import * as z from 'zod'
import { amountOutput, dayOutput } from '../account-output.ts'
import { defineEntry } from '../entry.ts'
import { name } from '../fields.ts'
import { stated } from '../stated.ts'
import { ASSET_NATURES } from '../vocabulary.ts'
import { quotedInstrument } from './asset.shared.ts'

/** What the gestures on an asset answer with. */
export const assetAnswer = z.object({
  asset: z.object({
    id: z.string(),
    name: z.string(),
    /** What quotes it. Null for what no source does, which is priced by hand. */
    instrumentId: z.string().nullable(),
    /** As the person said. Null on a quoted asset, which its source types. */
    nature: z.enum(ASSET_NATURES).nullable(),
    /** The price shown of what no source quotes, and its day. Null on a quoted asset, or before one was typed. */
    manual: z.object({ price: amountOutput, on: dayOutput }).nullable(),
  }),
})

export function shownAsset(asset: investments.Asset): z.input<typeof assetAnswer>['asset'] {
  const { manualPrice, manualPricedOn, ...rest } = asset
  const manual =
    manualPrice === null || manualPricedOn === null
      ? null
      : { price: { amount: manualPrice, currency: 'EUR' }, on: manualPricedOn }
  return { ...rest, manual }
}

/**
 * Declares an asset to follow, before anything happens on it or without anything
 * ever happening: what a source quotes, or what is priced by hand. An instrument the
 * person already holds gives back that asset, under the name it has.
 */
export const declareAsset = defineEntry({
  name: 'asset.declare',
  kind: 'gesture',
  access: 'owner',
  input: z.object({
    name,
    instrument: quotedInstrument.optional(),
    /** Only for what no source quotes, where nothing else can say it. */
    nature: z.enum(ASSET_NATURES).optional(),
  }),
  output: assetAnswer,
  async run({ sql, context: { userId } }, { instrument, ...said }) {
    const quoted = instrument && (await upsertInstrument(sql, instrument))
    const asset = await investments.declareAsset(sql, userId, stated({ ...said, instrument: quoted }))
    return { asset: shownAsset(asset) }
  },
})
