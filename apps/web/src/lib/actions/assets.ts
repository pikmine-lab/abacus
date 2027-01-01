import type { InstrumentKind, PriceSource } from '@abacus/application/vocabulary'
import { opt, str } from '@/lib/actions/shared'

/**
 * The instrument a panel looked up on a market, as the gestures take it, or
 * undefined when it looked none up. Its name is its reference: what it is
 * officially called is for its source to say, not for the form.
 */
export function instrumentOf(formData: FormData) {
  const source = opt(formData, 'source')
  if (source === undefined) return undefined
  const reference = str(formData, 'reference')
  return {
    kind: str(formData, 'kind') as Exclude<InstrumentKind, 'currency'>,
    priceSource: source as PriceSource,
    priceSourceRef: reference,
    name: reference,
    isin: opt(formData, 'isin') ?? null,
  }
}

/**
 * The asset a panel is about, as a gesture takes it: by id, picked from what is
 * already known, or the instrument looked up on the spot, for the gesture to
 * declare. Shared by the operation panel and the scheduled placement, which ask
 * it the same way. Undefined when the panel names none.
 */
export function assetOf(formData: FormData) {
  const instrument = instrumentOf(formData)
  if (instrument) return { name: str(formData, 'assetName'), instrument }
  const id = opt(formData, 'assetId')
  return id === undefined ? undefined : { id }
}
