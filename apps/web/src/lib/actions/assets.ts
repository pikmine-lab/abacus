import type { InstrumentKind } from '@abacus/core/domain'
import { declareAsset } from '@abacus/core/services/investments'
import { opt, str } from '@/lib/actions/shared'

/**
 * The asset a panel is about: the one that was picked from what is already
 * known, or the instrument looked up on the spot, declared here. Shared by the
 * operation panel and the scheduled placement, which ask it the same way.
 *
 * Declaring is idempotent, so a rejected submit can be corrected and sent again
 * without tripping over the asset it already created.
 */
export async function assetIdFrom(userId: string, formData: FormData): Promise<string | undefined> {
  const reference = opt(formData, 'reference')
  if (!reference) return opt(formData, 'assetId')
  const asset = await declareAsset(userId, {
    name: str(formData, 'assetName'),
    instrument: {
      kind: str(formData, 'kind') as InstrumentKind,
      priceSource: str(formData, 'source') as 'yahoo' | 'coingecko',
      priceSourceRef: reference,
      name: opt(formData, 'description') ?? str(formData, 'assetName'),
      isin: opt(formData, 'isin') ?? null,
    },
  })
  return asset.id
}
