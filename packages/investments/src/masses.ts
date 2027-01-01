import { add, amountOf, compare, type Money } from '@abacus/kernel'
import type { InstrumentKind } from '@abacus/market/vocabulary'
import { NOTHING, read } from './cents.ts'
import type { Holding } from './cost.ts'
import type { AssetNature } from './vocabulary.ts'

/** The holdings of one nature, with their totals: the split between masses is the allocation. */
export interface Mass<P> {
  nature: AssetNature
  /** In the order they were given. */
  positions: P[]
  /** Of the positions that have a price. */
  value: string
  costBasis: string
  /** Null while a position has no price: the others would understate it. */
  gain: string | null
  /** How many positions have no price, which says how partial the value is. */
  unpriced: number
}

const total = (amounts: readonly string[]): Money => amounts.map(read).reduce(add, NOTHING)
const known = (amounts: readonly (string | null)[]): string[] => amounts.filter((amount) => amount !== null)

/**
 * The positions by nature, the mass worth the most first; two worth the same
 * keep the order of their first position. A total adds up the amounts of its
 * lines as they are shown, to the cent, so that a reader who adds them finds it.
 */
export function massesOf<P extends Holding & { nature: AssetNature }>(positions: readonly P[]): Mass<P>[] {
  return [...Map.groupBy(positions, ({ nature }) => nature)]
    .map(([nature, held]) => {
      const values = known(held.map(({ value }) => value))
      const unpriced = held.length - values.length
      return {
        nature,
        positions: held,
        value: amountOf(total(values)),
        costBasis: amountOf(total(held.map(({ costBasis }) => costBasis))),
        gain: unpriced === 0 ? amountOf(total(known(held.map(({ gain }) => gain)))) : null,
        unpriced,
      }
    })
    .sort((a, b) => compare(read(b.value), read(a.value)))
}

/**
 * The mass an asset belongs to. Its instrument answers for what its source types:
 * `security` is quoted and not typed yet, and `currency` is never held. What the
 * person declared answers for the rest.
 */
export function natureOf(kind: InstrumentKind | null, declared: AssetNature | null): AssetNature {
  if (kind === 'equity' || kind === 'fund' || kind === 'crypto') return kind
  return declared ?? 'other'
}
