import type { CalendarDate } from '@abacus/kernel'
import { type Executor, Refusal } from '@abacus/platform'
import type { AccountBehavior, DayShift, DebitMode, MovementKind } from './vocabulary.ts'

/**
 * What the ledger keeps, as its readers get it: days as calendar days, amounts
 * as texts. What another module attaches to one of these rows (the activity of
 * an actor, the invoice a movement pays) is not in it: it is read there.
 */
export interface Account {
  id: string
  userId: string
  name: string
  institution: string | null
  behavior: AccountBehavior
  currency: string
  /** What the account already held on `openedOn`, before anything was declared. */
  openingBalance: string
  openedOn: CalendarDate | null
  closedOn: CalendarDate | null
}

export interface Actor {
  id: string
  userId: string
  name: string
  note: string | null
}

export interface Category {
  id: string
  userId: string
  name: string
  groupLabel: string | null
}

/**
 * A payment card, never its number. A deferred one carries its schedule: the
 * day that closes a cycle of purchases and the day the total is debited, each a
 * day of the month clamped to its end, each with its own way off a weekend.
 */
export interface Card {
  id: string
  userId: string
  name: string
  accountId: string
  /** The month printed on the card, as its first day: it works through its last. */
  expiryMonth: CalendarDate
  debitMode: DebitMode
  statementDay: number | null
  statementShift: DayShift | null
  debitDay: number | null
  debitShift: DayShift | null
}

export interface LedgerMovement {
  id: string
  userId: string
  /** The day the money moved: on a deferred card, the debit of its statement. */
  happenedOn: CalendarDate
  amount: string
  currency: string
  sourceAccountId: string | null
  sourceActorId: string | null
  targetAccountId: string | null
  targetActorId: string | null
  kind: MovementKind
  categoryId: string | null
  note: string | null
  /** The balance check whose gap this movement settles. */
  balanceCheckId: string | null
  /** What was paid abroad: `amount` is then its counter-value, frozen at declaration. */
  originalAmount: string | null
  originalCurrency: string | null
  /** The month it is about, as its first day, when that is not the month it settled in. */
  accrualMonth: CalendarDate | null
  countedInMonth: CalendarDate
  /** Out of every analysis, while every balance still counts it. */
  ghost: boolean
  cardId: string | null
  /** Deferred card only: the day of the purchase, and the statement that debits it. */
  purchasedOn: CalendarDate | null
  cardStatementId: string | null
  /** A purchase whose statement has no debit day yet: it is in no balance. */
  awaitingDebit: boolean
}

/*
 * Each reader refuses what belongs to someone else in the words of what does
 * not exist: whoever asks learns nothing about it.
 */

/** Refuses with `account_not_found`. */
export async function accountOf(sql: Executor, userId: string, id: string): Promise<Account> {
  const [account] = await sql<Account[]>`
    select id, user_id, name, institution, behavior, currency, opening_balance, opened_on, closed_on
    from ledger.account where user_id = ${userId} and id = ${id}
  `
  if (!account) throw new Refusal('account_not_found', `No account ${id} for this user`)
  return account
}

/**
 * Holds these accounts until the transaction ends, and gives them as they then
 * stand, each once, by ascending id. A gesture that writes on an account
 * because of what it is calls this before judging it: until the gesture is
 * over, `editAccount` waits, and so the behavior read here stays true.
 *
 * It keeps nothing else waiting: neither another gesture that holds the same
 * accounts, nor a movement written on them, nor their closing. An account read
 * open here may be closed before the gesture ends.
 *
 * Refuses with `account_not_found`, which names the first one missing.
 */
export async function holdAccounts(tx: Executor, userId: string, ids: readonly string[]): Promise<Account[]> {
  const held = await tx<Account[]>`
    select id, user_id, name, institution, behavior, currency, opening_balance, opened_on, closed_on
    from ledger.account where user_id = ${userId} and id = any(${[...ids]}::uuid[])
    order by id for key share
  `
  const found = new Set(held.map(({ id }) => id))
  // An id may be written in capitals: the base gives it back in lower case.
  const missing = ids.find((id) => !found.has(id.toLowerCase()))
  if (missing !== undefined) throw new Refusal('account_not_found', `No account ${missing} for this user`)
  return held
}

/** Refuses with `actor_not_found`. */
export async function actorOf(sql: Executor, userId: string, id: string): Promise<Actor> {
  const [actor] = await sql<Actor[]>`
    select id, user_id, name, note from ledger.actor where user_id = ${userId} and id = ${id}
  `
  if (!actor) throw new Refusal('actor_not_found', `No actor ${id} for this user`)
  return actor
}

/** Refuses with `category_not_found`. */
export async function categoryOf(sql: Executor, userId: string, id: string): Promise<Category> {
  const [category] = await sql<Category[]>`
    select id, user_id, name, group_label from ledger.category where user_id = ${userId} and id = ${id}
  `
  if (!category) throw new Refusal('category_not_found', `No category ${id} for this user`)
  return category
}

/** Refuses with `card_not_found`. */
export async function cardOf(sql: Executor, userId: string, id: string): Promise<Card> {
  const [card] = await sql<Card[]>`
    select id, user_id, name, account_id, expiry_month, debit_mode,
           statement_day, statement_shift, debit_day, debit_shift
    from ledger.card where user_id = ${userId} and id = ${id}
  `
  if (!card) throw new Refusal('card_not_found', `No card ${id} for this user`)
  return card
}
