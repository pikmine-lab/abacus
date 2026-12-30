/**
 * What a person owns and what moves: their accounts, the actors they deal
 * with, their categories, their cards, every movement of money, and the checks
 * that hold it all against the bank. The balance of an account is defined here
 * and nowhere else.
 *
 * - `listAccounts`, `balancesOn`, `balanceOf` and `balanceSeries` give what the
 *   accounts hold, on a day or day by day, all from the same entries.
 *   `defaultWindow` and `firstDeclaredDay` give the days worth drawing.
 * - `accountOf`, `actorOf`, `categoryOf` and `cardOf` read one row by its id,
 *   and refuse with `<what>_not_found` what is missing or someone else's.
 * - `recordCashEntry`, `correctCashEntry` and `deleteCashEntry` keep the money
 *   that moves inside an investment account (a purchase, a fee, a sale, a
 *   dividend): it changes the balance and is neither an expense nor an income.
 * - `createCard`, `editCard`, `deleteCard` and `listCards` keep the payment
 *   cards; `cardStatements` and `confirmStatement` the statements that debit
 *   what a deferred one bought.
 *
 * This module depends on no other. What another one attaches to a movement or
 * to an actor is not read here.
 */
export {
  balanceOf,
  balanceSeries,
  balancesOn,
  defaultWindow,
  firstDeclaredDay,
  listAccounts,
} from './balance.ts'
export {
  type CardEdit,
  type CardInput,
  type CardState,
  createCard,
  deleteCard,
  editCard,
  listCards,
} from './cards.ts'
export { type CashEntryInput, correctCashEntry, deleteCashEntry, recordCashEntry } from './cash.ts'
export {
  type Account,
  type Actor,
  accountOf,
  actorOf,
  type Card,
  type Category,
  cardOf,
  categoryOf,
  type LedgerMovement,
} from './rows.ts'
export { cardStatements, confirmStatement, type Statement } from './statements.ts'
export {
  ACCOUNT_BEHAVIORS,
  type AccountBehavior,
  DAY_SHIFTS,
  type DayShift,
  DEBIT_MODES,
  type DebitMode,
  debitDateOf,
  isValidOn,
  MOVEMENT_KINDS,
  type MovementKind,
} from './vocabulary.ts'
