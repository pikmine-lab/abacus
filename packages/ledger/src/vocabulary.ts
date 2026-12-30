import { type SortChoice, type SortFields, sortBy } from '@abacus/platform/sort'

/**
 * The closed values of the ledger, how its short lists are ordered and how a search
 * is read. Nothing here reaches the database, so a component running in the
 * browser can import it.
 */
export { type CardSchedule, debitDateOf, isValidOn } from './calendar.ts'
export {
  CATEGORY_SORTS,
  type CategorySortField,
  DEFAULT_CATEGORY_SORT,
  sortCategories,
} from './category-order.ts'
export { MAX_SEARCH_TERMS, matchesSearch, type SearchTerm, searchTerms } from './search.ts'

/** What an account is for. Only an `investment` one carries operations. */
export const ACCOUNT_BEHAVIORS = ['payment', 'savings', 'investment'] as const
export type AccountBehavior = (typeof ACCOUNT_BEHAVIORS)[number]

/** What a movement is, from its two ends: a transfer runs between two owned accounts. */
export const MOVEMENT_KINDS = ['expense', 'income', 'transfer'] as const
export type MovementKind = (typeof MOVEMENT_KINDS)[number]

/** What a list of movements can be sorted on: the columns its reader sees, and nothing else. */
export type MovementSortField = 'date' | 'counterparty' | 'account' | 'category' | 'amount'
export type MovementSort = SortChoice<MovementSortField>

export const MOVEMENT_SORTS: SortFields<MovementSortField> = {
  date: 'desc',
  counterparty: 'asc',
  account: 'asc',
  category: 'asc',
  amount: 'desc',
}

/** The date, newest first: a ledger is read as a history before it is read as a ranking. */
export const DEFAULT_MOVEMENT_SORT: MovementSort = { field: 'date', direction: 'desc' }

/** When the purchases of a card leave the account: one by one, or grouped on a later day. */
export const DEBIT_MODES = ['immediate', 'deferred'] as const
export type DebitMode = (typeof DEBIT_MODES)[number]

/** Where a scheduled day goes when it falls on a weekend. */
export const DAY_SHIFTS = ['none', 'previous', 'next'] as const
export type DayShift = (typeof DAY_SHIFTS)[number]

/** The longest note a person writes on a balance check, in characters: a few sentences, enough to say why. */
export const NOTE_MAX_LENGTH = 500

/** Past this many days a balance check no longer vouches for its account. */
export const STALE_AFTER_DAYS = 45

/**
 * What a list of accounts offers to be ordered on. The name is the default: an
 * account is looked up before it is compared.
 */
export type AccountSortField = 'name' | 'balance' | 'checked'

export const ACCOUNT_SORTS: SortFields<AccountSortField> = {
  name: 'asc',
  balance: 'desc',
  // Oldest check first: this criterion is read to find what to check next.
  checked: 'asc',
}

export const DEFAULT_ACCOUNT_SORT: SortChoice<AccountSortField> = { field: 'name', direction: 'asc' }

/** One account and the day its balance was last checked, which is what `checked` ranks on. */
export interface CheckedAccount {
  account: { name: string; balance: string }
  lastCheckedOn: string | null
}

export function sortAccounts<T extends CheckedAccount>(
  items: T[],
  sort: SortChoice<AccountSortField> = DEFAULT_ACCOUNT_SORT,
): T[] {
  return sortBy(
    items,
    ({ account, lastCheckedOn }) => {
      if (sort.field === 'balance') return Number(account.balance)
      // Never checked is not unknown, which would sort last both ways: it is the
      // oldest a check can be, and the account that most needs one.
      if (sort.field === 'checked') return lastCheckedOn ?? ''
      return account.name
    },
    sort.direction,
  )
}
