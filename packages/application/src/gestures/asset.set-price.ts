import { setManualPrice } from '@abacus/investments'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { day, id } from '../fields.ts'
import { assetAnswer, shownAsset } from './asset.declare.ts'
import { decimal } from './operation.record.ts'

/**
 * Records what one unit of an asset was worth on a day, in euros, when no source quotes
 * it. A second price for the same day replaces the first. The answer shows the latest
 * day, which is not this one when an older price is being typed.
 */
export const setAssetPrice = defineEntry({
  name: 'asset.set-price',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id, price: decimal, on: day }),
  output: assetAnswer,
  async run({ sql, context: { userId } }, { id, ...said }) {
    return { asset: shownAsset(await setManualPrice(sql, userId, id, said)) }
  },
})
