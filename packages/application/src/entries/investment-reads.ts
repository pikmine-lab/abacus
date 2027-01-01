import type { Entry } from '../entry.ts'
import { assetPriceHistory } from '../queries/asset.price-history.ts'
import { assets } from '../queries/assets.ts'
import { operations } from '../queries/operations.ts'
import { portfolioHistory } from '../queries/portfolio.history.ts'
import { portfolio } from '../queries/portfolio.ts'

export type { AssetRead } from '../queries/assets.ts'
export type { OperationRead } from '../queries/operations.ts'
export type { ValuationDayRead } from '../queries/portfolio.history.ts'
export type { HeldAssetRead, MassRead, PositionRead } from '../queries/portfolio.ts'
export { assetPriceHistory, assets, operations, portfolio, portfolioHistory }

/**
 * What a person holds, what it is worth and how it got there. Each is
 * exported from here, which puts it within reach of the interfaces, and listed
 * below, which puts it under the checks that go through every entry.
 */
export const investmentReadEntries: readonly Entry[] = [
  portfolio,
  portfolioHistory,
  assets,
  assetPriceHistory,
  operations,
]
