import type { Entry } from '../entry.ts'
import { closeAccount } from '../gestures/account.close.ts'
import { createAccount } from '../gestures/account.create.ts'
import { editAccount } from '../gestures/account.edit.ts'
import { reopenAccount } from '../gestures/account.reopen.ts'
import { createCategory } from '../gestures/category.create.ts'
import { editCategory } from '../gestures/category.edit.ts'
import { dailyBalance } from '../queries/account.daily-balance.ts'
import { accounts } from '../queries/accounts.ts'
import { categories } from '../queries/categories.ts'

export {
  accounts,
  categories,
  closeAccount,
  createAccount,
  createCategory,
  dailyBalance,
  editAccount,
  editCategory,
  reopenAccount,
}

/**
 * The entries on accounts, cards, statements and categories. Each is exported
 * from here, which puts it within reach of the interfaces, and listed below,
 * which puts it under the checks that go through every entry.
 */
export const accountEntries: readonly Entry[] = [
  createAccount,
  editAccount,
  closeAccount,
  reopenAccount,
  createCategory,
  editCategory,
  categories,
  accounts,
  dailyBalance,
]
