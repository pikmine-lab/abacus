/**
 * What a person owns and what moves: their accounts, the actors they deal
 * with, their categories, their cards, every movement of money, and the checks
 * that hold it all against the bank. The balance of an account is defined here
 * and nowhere else.
 *
 * - `createAccount`, `editAccount`, `closeAccount` and `reopenAccount` keep the
 *   accounts; each says above it what it refuses.
 * - `listAccounts`, `balancesOn`, `balanceOf` and `balanceSeries` give what the
 *   accounts hold, on a day or day by day, all from the same entries.
 *   `defaultWindow` and `firstDeclaredDay` give the days worth drawing.
 * - `changeBetween` gives what the open accounts gained between two days, the
 *   money of the cash entries left out.
 * - `contributionsOn` and `contributionSeries` give what was put into the
 *   accounts they are asked for, closed ones included, on a day or day by day:
 *   their balance without the cash entries.
 * - `accountOf`, `actorOf`, `categoryOf` and `cardOf` read one row by its id,
 *   and refuse with `<what>_not_found` what is missing or someone else's.
 *   `holdAccounts` reads accounts and keeps their behavior as it is until the
 *   transaction ends, for a gesture that depends on it.
 * - `findActor` says who answers to a name, or who comes close. `resolveActor`
 *   gives the actor of a gesture and creates it when allowed to, refusing with
 *   `actor_unknown` otherwise. `createActor`, `editActor`, `addAlias` and
 *   `mergeActors` keep one actor per person or shop: a name already taken is
 *   refused with `actor_exists`, an alias with `alias_taken`, an actor merged
 *   into itself with `merge_self`. `listActors` reads them all.
 * - `createCategory`, `editCategory` and `findOrCreateCategory` keep the
 *   categories, and refuse a name already taken with `category_exists`.
 *   `listCategories` reads them all.
 * - `recordCashEntry`, `correctCashEntry` and `deleteCashEntry` keep the money
 *   that moves inside an investment account (a purchase, a fee, a sale, a
 *   dividend): it changes the balance and is neither an expense nor an income.
 * - `declareMovement`, `correctMovement` and `deleteMovement` keep the money
 *   that moves; `getMovements` reads it back. A movement in a foreign currency
 *   converts at a rate read before the transaction, which `rateNeedsOf` and
 *   `correctionRateNeeds` ask for. `settledMovements` gives some of them in the
 *   order they were paid, and `holdMovements` holds them before what is tied to
 *   them is read, or before they are deleted.
 * - `listMovements` gives a selection of them a page at a time, in the order
 *   asked for, and `selectionTotals` what the whole selection adds up to.
 * - `createCard`, `editCard`, `deleteCard` and `listCards` keep the payment
 *   cards; `cardStatements` and `confirmStatement` the statements that debit
 *   what a deferred one bought.
 * - `recordBalanceCheck`, `correctBalanceCheck` and `deleteBalanceCheck` hold
 *   the books against the bank, and `settleCheckGap` settles a gap with one
 *   movement; `planCheckCorrection` says what a correction does to it.
 *   `checkOf`, `latestChecks` and `listChecks` read the checks.
 *
 * What a correction reads before it writes, it holds first, in one order
 * everywhere: the accounts by ascending id or the balance check, then the card,
 * then the movements by ascending id, then the statement. A gesture about
 * several movements holds them all in one call to `holdMovements`, before it
 * reads any, and one about several accounts in one call to `holdAccounts`.
 *
 * What another module attaches to a movement has its place in that order too:
 * the commitment a movement paid and its installments come before all of these,
 * the shares owed on it and paid back by it after all of them. A gesture that
 * took them otherwise would wait for one that waits for it.
 *
 * This module depends on no other. What another one attaches to a movement or
 * to an actor is not read here.
 */
export {
  type AccountEdit,
  closeAccount,
  createAccount,
  editAccount,
  type NewAccount,
  reopenAccount,
} from './accounts.ts'
export {
  type ActorEdit,
  type ActorRef,
  addAlias,
  createActor,
  editActor,
  findActor,
  listActors,
  mergeActors,
  type NewActor,
  resolveActor,
} from './actors.ts'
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
  type CategoryEdit,
  createCategory,
  editCategory,
  findOrCreateCategory,
  listCategories,
  type NewCategory,
} from './categories.ts'
export { changeBetween } from './change.ts'
export {
  type Check,
  type CheckEdit,
  checkOf,
  correctBalanceCheck,
  deleteBalanceCheck,
  latestChecks,
  listChecks,
  type NewCheck,
  planCheckCorrection,
  recordBalanceCheck,
  type Settlement,
  settleCheckGap,
} from './checks.ts'
export { contributionSeries, contributionsOn } from './contributions.ts'
export { listMovements, type MovementFilters, selectionTotals } from './movement-list.ts'
export {
  correctionRateNeeds,
  correctMovement,
  declareMovement,
  deleteMovement,
  getMovements,
  holdMovements,
  type MovementEdit,
  type MovementInput,
  type RateLookup,
  type RateNeed,
  rateNeedsOf,
  type SettledMovement,
  settledMovements,
} from './movements.ts'
export {
  type Account,
  type Actor,
  accountOf,
  actorOf,
  type Card,
  type Category,
  cardOf,
  categoryOf,
  holdAccounts,
  type LedgerMovement,
} from './rows.ts'
export { cardStatements, confirmStatement, type Statement } from './statements.ts'
export {
  ACCOUNT_BEHAVIORS,
  ACCOUNT_SORTS,
  type AccountBehavior,
  type AccountSortField,
  CATEGORY_SORTS,
  type CategorySortField,
  type CheckedAccount,
  DAY_SHIFTS,
  type DayShift,
  DEBIT_MODES,
  DEFAULT_ACCOUNT_SORT,
  DEFAULT_CATEGORY_SORT,
  DEFAULT_MOVEMENT_SORT,
  type DebitMode,
  debitDateOf,
  isValidOn,
  MAX_SEARCH_TERMS,
  MOVEMENT_KINDS,
  MOVEMENT_SORTS,
  type MovementKind,
  type MovementSort,
  type MovementSortField,
  matchesSearch,
  NOTE_MAX_LENGTH,
  type SearchTerm,
  STALE_AFTER_DAYS,
  searchTerms,
  sortAccounts,
  sortCategories,
} from './vocabulary.ts'
