import type { Entry } from '../entry.ts'
import { declareAsset } from '../gestures/asset.declare.ts'
import { renameAsset } from '../gestures/asset.rename.ts'
import { setAssetPrice } from '../gestures/asset.set-price.ts'
import { stopFollowing } from '../gestures/asset.unfollow.ts'
import { correctOperation } from '../gestures/operation.correct.ts'
import { deleteOperation } from '../gestures/operation.delete.ts'
import { recordOperations } from '../gestures/operation.record.ts'

export {
  correctOperation,
  declareAsset,
  deleteOperation,
  recordOperations,
  renameAsset,
  setAssetPrice,
  stopFollowing,
}

/**
 * The gestures on the assets and on what happens inside the investment accounts. Each is
 * exported from here, which puts it within reach of the interfaces, and listed
 * below, which puts it under the checks that go through every entry.
 */
export const investmentEntries: readonly Entry[] = [
  declareAsset,
  renameAsset,
  setAssetPrice,
  stopFollowing,
  recordOperations,
  correctOperation,
  deleteOperation,
]
