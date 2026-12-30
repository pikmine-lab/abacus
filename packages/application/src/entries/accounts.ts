import type { Entry } from '../entry.ts'
import { closeAccount } from '../gestures/account.close.ts'
import { createAccount } from '../gestures/account.create.ts'
import { editAccount } from '../gestures/account.edit.ts'
import { reopenAccount } from '../gestures/account.reopen.ts'
import { createCard } from '../gestures/card.create.ts'
import { deleteCard } from '../gestures/card.delete.ts'
import { editCard } from '../gestures/card.edit.ts'
import { undoStatement } from '../gestures/card-statement.undo.ts'
import { validateStatement } from '../gestures/card-statement.validate.ts'
import { createCategory } from '../gestures/category.create.ts'
import { editCategory } from '../gestures/category.edit.ts'
import { dailyBalance } from '../queries/account.daily-balance.ts'
import { accounts } from '../queries/accounts.ts'
import { cardStatements } from '../queries/card-statements.ts'
import { cards } from '../queries/cards.ts'
import { categories } from '../queries/categories.ts'
import { wealthChange } from '../queries/wealth.change.ts'

export {
  accounts,
  cardStatements,
  cards,
  categories,
  closeAccount,
  createAccount,
  createCard,
  createCategory,
  dailyBalance,
  deleteCard,
  editAccount,
  editCard,
  editCategory,
  reopenAccount,
  undoStatement,
  validateStatement,
  wealthChange,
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
  wealthChange,
  createCard,
  editCard,
  deleteCard,
  validateStatement,
  undoStatement,
  cards,
  cardStatements,
]
