import { type SortChoice, type SortFields, sortBy } from '@abacus/platform/sort'
import type { Category } from './rows.ts'

/**
 * What a list of categories offers to be ordered on. It opens grouped, the
 * order it is read in when checking what is filed where.
 */
export type CategorySortField = 'name' | 'group'

export const CATEGORY_SORTS: SortFields<CategorySortField> = { name: 'asc', group: 'asc' }

export const DEFAULT_CATEGORY_SORT: SortChoice<CategorySortField> = { field: 'group', direction: 'asc' }

export function sortCategories<T extends Pick<Category, 'name' | 'groupLabel'>>(
  categories: T[],
  sort: SortChoice<CategorySortField> = DEFAULT_CATEGORY_SORT,
): T[] {
  if (sort.field === 'name') return sortBy(categories, (c) => c.name, sort.direction)
  // Grouped, then alphabetical inside a group: a group with a single category
  // would otherwise land wherever the previous order left it.
  return sortBy(
    sortBy(categories, (c) => c.name, 'asc'),
    (c) => c.groupLabel,
    sort.direction,
  )
}
