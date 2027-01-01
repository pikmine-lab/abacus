import * as investments from '@abacus/investments'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { id, name } from '../fields.ts'
import { assetAnswer, shownAsset } from './asset.declare.ts'

/** Changes what the person calls an asset. What quotes it keeps its own name. */
export const renameAsset = defineEntry({
  name: 'asset.rename',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id, name }),
  output: assetAnswer,
  async run({ sql, context: { userId } }, { id, name }) {
    return { asset: shownAsset(await investments.renameAsset(sql, userId, id, name)) }
  },
})
