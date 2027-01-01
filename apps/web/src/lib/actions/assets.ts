import type { InstrumentKind, PriceSource } from '@abacus/application/vocabulary'
import { declareAsset } from '@abacus/core/services/investments'
import { opt, str } from '@/lib/actions/shared'

/**
 * The asset a panel is about, as a gesture takes it: by id, picked from what is
 * already known, or the instrument looked up on the spot, for the gesture to
 * declare. Shared by the operation panel and the scheduled placement, which ask
 * it the same way. Undefined when the panel names none.
 */
export function assetOf(formData: FormData) {
  const reference = opt(formData, 'reference')
  if (!reference) {
    const id = opt(formData, 'assetId')
    return id === undefined ? undefined : { id }
  }
  const name = str(formData, 'assetName')
  return {
    name,
    instrument: {
      kind: str(formData, 'kind') as Exclude<InstrumentKind, 'currency'>,
      priceSource: str(formData, 'source') as PriceSource,
      priceSourceRef: reference,
      name: opt(formData, 'description') ?? name,
      isin: opt(formData, 'isin') ?? null,
    },
  }
}

/**
 * The same as an id, the instrument declared first when it has to be. Declaring
 * is idempotent, so a rejected submit can be corrected and sent again without
 * tripping over the asset it already created.
 */
export async function assetIdFrom(userId: string, formData: FormData): Promise<string | undefined> {
  const asset = assetOf(formData)
  if (!asset || 'id' in asset) return asset?.id
  return (await declareAsset(userId, asset)).id
}
