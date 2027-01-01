import type { SortChoice, SortFields } from '@abacus/platform/sort'

/**
 * The closed values of what a person holds, and how its lists are ordered.
 * Nothing here reaches the database, so a component running in the browser can
 * import it.
 */

/** The mass an asset belongs to. `other` is what nobody classified. */
export const ASSET_NATURES = ['equity', 'fund', 'crypto', 'bond', 'real_estate', 'other'] as const
export type AssetNature = (typeof ASSET_NATURES)[number]

/** What happens inside an investment account. Only a `buy` and a `sell` move a quantity. */
export const OPERATION_TYPES = ['buy', 'sell', 'dividend', 'fee'] as const
export type OperationType = (typeof OPERATION_TYPES)[number]

/** What a list of operations can be sorted on. */
export type OperationSortField = 'date' | 'type' | 'asset' | 'quantity' | 'amount'
export type OperationSort = SortChoice<OperationSortField>

export const OPERATION_SORTS: SortFields<OperationSortField> = {
  date: 'desc',
  type: 'asc',
  asset: 'asc',
  quantity: 'desc',
  amount: 'desc',
}

/** The date, newest first: a journal is read as a history before it is read as a ranking. */
export const DEFAULT_OPERATION_SORT: OperationSort = { field: 'date', direction: 'desc' }

/** What a list of holdings can be sorted on: the columns its reader sees. */
export type PositionSortField = 'name' | 'quantity' | 'price' | 'value' | 'gain'
export type PositionSort = SortChoice<PositionSortField>

export const POSITION_SORTS: SortFields<PositionSortField> = {
  name: 'asc',
  quantity: 'desc',
  price: 'desc',
  value: 'desc',
  gain: 'desc',
}

/** The value, biggest first: what weighs the most is the first thing a portfolio is read for. */
export const DEFAULT_POSITION_SORT: PositionSort = { field: 'value', direction: 'desc' }
