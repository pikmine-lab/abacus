import { abs, amountOf, type CalendarDate, compare, currency, money, round } from '@abacus/kernel'
import { type Executor, Refusal } from '@abacus/platform'
import { claim, holds, NOBODY } from './names.ts'
import { type Account, accountOf } from './rows.ts'
import { ACCOUNT_BEHAVIORS, type AccountBehavior } from './vocabulary.ts'

/**
 * An account is declared with the money it already holds: its opening balance,
 * what was there before anything was typed in. That money is not a movement, it
 * has no counterparty and no category, and no analysis of flows ever counts it;
 * only balances do, from the day it is stated for.
 *
 * So an opening that is not zero is refused without its day. Negative is fine:
 * an account can be taken over overdrawn.
 */
export interface NewAccount {
  name: string
  behavior: AccountBehavior
  institution?: string | null
  /** Euros when it is not said. */
  currency?: string
  /** Signed, zero when it is not said. */
  openingBalance?: string
  openedOn?: CalendarDate | null
}

/** What a correction may touch; anything absent keeps its value. */
export interface AccountEdit {
  name?: string
  institution?: string | null
  behavior?: AccountBehavior
  openingBalance?: string
  openedOn?: CalendarDate | null
}

/** The first amount too long for the column: it keeps ten digits before the point. */
const TOO_LARGE = '10000000000'

/** Judged as the table keeps it, to the cent. */
function openingOf(raw: string, code: string, openedOn: CalendarDate | null): string {
  const unit = currency(code)
  const opening = round(money(raw, unit))
  if (compare(abs(opening), money(TOO_LARGE, unit)) >= 0)
    throw new Refusal('invalid_input', 'An opening balance has ten digits before the point at most')
  if (compare(opening, money('0', unit)) !== 0 && !openedOn)
    throw new Refusal(
      'opening_needs_its_day',
      'An opening balance needs the day the account opened: that is the day it starts counting',
    )
  return amountOf(opening)
}

/** An interface may hand over what a form held, whatever its type says. */
function checkBehavior(behavior: AccountBehavior): void {
  if (!ACCOUNT_BEHAVIORS.includes(behavior)) throw new Refusal('invalid_input', 'Unknown account behavior')
}

const named = (sql: Executor, userId: string, name: string) => sql<{ id: string }[]>`
  select id from ledger.account where user_id = ${userId} and ${holds(sql, 'name', name)}
`

const taken = (name: string | undefined) =>
  new Refusal('account_exists', `An account already uses the name "${name}"`)

/** Refuses with `account_exists`, `opening_needs_its_day` and `invalid_input`. */
export async function createAccount(tx: Executor, userId: string, input: NewAccount): Promise<Account> {
  checkBehavior(input.behavior)
  const code = input.currency ?? 'EUR'
  const openedOn = input.openedOn ?? null
  const opening = openingOf(input.openingBalance ?? '0', code, openedOn)
  const [created] = await claim(
    taken(input.name),
    named(tx, userId, input.name),
    null,
    () => tx<[{ id: string }]>`
      insert into ledger.account (user_id, name, institution, behavior, currency, opening_balance, opened_on)
      values (${userId}, ${input.name}, ${input.institution ?? null}, ${input.behavior}, ${code},
              ${opening}, ${openedOn})
      returning id
    `,
  )
  return await accountOf(tx, userId, created.id)
}

/**
 * Corrects what an account says about itself, its opening included: every
 * balance of the account descends from it, and it is easily read from the wrong
 * statement. The behavior no longer moves once money moved inside the account,
 * which only an investment one can hold, nor while plans feed it, as `facts` says.
 *
 * `plans` is asked only when the behavior moves, and once the account is held: a
 * plan that was being declared on it is then counted. It must hold nothing itself,
 * since what it counts is held before an account.
 *
 * Refuses with `account_not_found`, `account_exists`, `account_has_operations`,
 * `account_has_plans`, `opening_needs_its_day` and `invalid_input`.
 */
export async function editAccount(
  tx: Executor,
  userId: string,
  id: string,
  input: AccountEdit,
  facts?: { plans: () => Promise<number> },
): Promise<Account> {
  // Held until the transaction ends: the opening and its day are judged
  // together, and two corrections could each change one of them. In full, which
  // is what waits for `holdAccounts`: an operation being written on the account
  // is seen here before its behavior is judged.
  await tx`select from ledger.account where user_id = ${userId} and id = ${id} for update`
  const account = await accountOf(tx, userId, id)
  const behavior = input.behavior ?? account.behavior
  if (behavior !== account.behavior) {
    checkBehavior(behavior)
    const [operated] = await tx`select from ledger.cash_entry where account_id = ${id} limit 1`
    if (operated)
      throw new Refusal(
        'account_has_operations',
        `Account "${account.name}" carries investment operations: its behavior cannot change`,
      )
    if (facts && (await facts.plans()) > 0)
      throw new Refusal(
        'account_has_plans',
        `Scheduled placements feed "${account.name}": its behavior cannot change`,
      )
  }
  const openedOn = input.openedOn === undefined ? account.openedOn : input.openedOn
  const opening = openingOf(input.openingBalance ?? account.openingBalance, account.currency, openedOn)
  const institution = input.institution === undefined ? account.institution : input.institution
  await claim(
    taken(input.name),
    input.name === undefined ? NOBODY : named(tx, userId, input.name),
    id,
    () => tx`
      update ledger.account
      set name = ${input.name ?? account.name}, institution = ${institution}, behavior = ${behavior},
          opening_balance = ${opening}, opened_on = ${openedOn}, updated_at = now()
      where user_id = ${userId} and id = ${id}
    `,
  )
  return await accountOf(tx, userId, id)
}

async function setClosedOn(
  tx: Executor,
  userId: string,
  id: string,
  closedOn: CalendarDate | null,
): Promise<Account> {
  await tx`
    update ledger.account set closed_on = ${closedOn}, updated_at = now()
    where user_id = ${userId} and id = ${id}
  `
  return await accountOf(tx, userId, id)
}

/** A closed account keeps its history and accepts no new movement. Refuses with `account_not_found`. */
export async function closeAccount(
  tx: Executor,
  userId: string,
  id: string,
  on: CalendarDate,
): Promise<Account> {
  return await setClosedOn(tx, userId, id, on)
}

/** Undoes a close: closing the wrong account is no dead end. Refuses with `account_not_found`. */
export async function reopenAccount(tx: Executor, userId: string, id: string): Promise<Account> {
  return await setClosedOn(tx, userId, id, null)
}
