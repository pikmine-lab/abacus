import { type CalendarDate, endOfMonth, firstDayOf, monthOf } from '@abacus/kernel'
import { type Executor, Refusal } from '@abacus/platform'
import type { Account } from './rows.ts'

/**
 * The balance of an account on a day: what its entries dated up to that day add
 * up to. `entries` says what an entry is, and every balance is read from it: a
 * list, a check and a curve never disagree on what the bank should show.
 *
 * A balance is the money on the account and nothing else, whatever an analysis
 * leaves out: a ghost movement counts, and so does an internal transfer. An
 * investment account holds its cash, its holdings being valued apart.
 */

/**
 * What entered and left the accounts of a person: `account_id`, `day`, and
 * `amount`, positive when the account receives.
 *
 * - A movement, on the day the money moved. A purchase on a deferred card has
 *   left nothing until its statement has a debit day.
 * - A cash entry.
 * - The opening, on the day it is stated for: a balance before that day has
 *   nothing to say about it.
 */
export function entries(sql: Executor, userId: string, exceptMovementId?: string) {
  const debited = sql`
    from ledger.movement m
    left join ledger.card_statement s on s.id = m.card_statement_id
    where m.user_id = ${userId} and (m.card_statement_id is null or s.debited_on is not null)
      ${exceptMovementId ? sql`and m.id <> ${exceptMovementId}` : sql``}
  `
  return sql`
    select m.target_account_id as account_id, m.happened_on as day, m.amount ${debited}
      and m.target_account_id is not null
    union all
    select m.source_account_id, m.happened_on, -m.amount ${debited}
      and m.source_account_id is not null
    union all
    select c.account_id, c.happened_on, c.amount from ledger.cash_entry c where c.user_id = ${userId}
    union all
    select o.id, o.opened_on, o.opening_balance from ledger.account o
    where o.user_id = ${userId} and o.opened_on is not null
  `
}

/** Every account of the person, closed ones included, by name, with its balance on that day. */
export async function listAccounts(
  sql: Executor,
  userId: string,
  on: CalendarDate,
): Promise<(Account & { balance: string })[]> {
  return await sql<(Account & { balance: string })[]>`
    select a.id, a.user_id, a.name, a.institution, a.behavior, a.currency,
           a.opening_balance, a.opened_on, a.closed_on,
           coalesce(b.balance, 0)::numeric(14,2) as balance
    from ledger.account a
    left join (
      select e.account_id, sum(e.amount) as balance
      from (${entries(sql, userId)}) e
      where e.day <= ${on}
      group by e.account_id
    ) b on b.account_id = a.id
    where a.user_id = ${userId}
    order by a.name
  `
}

async function balances(
  sql: Executor,
  userId: string,
  on: CalendarDate,
  accountIds: readonly string[],
  exceptMovementId?: string,
): Promise<Map<string, string>> {
  // The accounts are named twice: inside, so that only their entries are read.
  const rows = await sql<{ id: string; balance: string }[]>`
    select a.id, coalesce(b.balance, 0)::numeric(14,2) as balance
    from ledger.account a
    left join (
      select e.account_id, sum(e.amount) as balance
      from (${entries(sql, userId, exceptMovementId)}) e
      where e.day <= ${on} and e.account_id = any(${[...accountIds]}::uuid[])
      group by e.account_id
    ) b on b.account_id = a.id
    where a.user_id = ${userId} and a.id = any(${[...accountIds]}::uuid[])
  `
  return new Map(rows.map((row) => [row.id, row.balance]))
}

/** The balance of each of these accounts on that day; one that is missing or someone else's is left out. */
export async function balancesOn(
  sql: Executor,
  userId: string,
  on: CalendarDate,
  accountIds: readonly string[],
): Promise<Map<string, string>> {
  return await balances(sql, userId, on, accountIds)
}

/**
 * The balance of one account on that day. `exceptMovementId` leaves a movement
 * out: a balance check is computed without the adjustment that settles it.
 * Refuses with `account_not_found`.
 */
export async function balanceOf(
  sql: Executor,
  userId: string,
  accountId: string,
  on: CalendarDate,
  exceptMovementId?: string,
): Promise<string> {
  const balance = (await balances(sql, userId, on, [accountId], exceptMovementId)).get(accountId)
  if (balance === undefined) throw new Refusal('account_not_found', `No account ${accountId} for this user`)
  return balance
}

/**
 * The balance of every open account, or of the one given, on each day of the
 * window, by day. The window is honoured as asked, the days before an account
 * holds anything included: `defaultWindow` and `firstDeclaredDay` help choose
 * one.
 */
export async function balanceSeries(
  sql: Executor,
  userId: string,
  window: { from: CalendarDate; to: CalendarDate },
  accountId?: string,
): Promise<{ day: CalendarDate; accountId: string; balance: string }[]> {
  return await sql<{ day: CalendarDate; accountId: string; balance: string }[]>`
    with days as (
      select generate_series(${window.from}::date, ${window.to}::date, interval '1 day')::date as day
    ),
    -- What came before the window is what its first day starts from.
    moved as (
      select e.account_id, greatest(e.day, ${window.from}::date) as day, sum(e.amount) as amount
      from (${entries(sql, userId)}) e
      where e.day <= ${window.to}::date ${accountId ? sql`and e.account_id = ${accountId}` : sql``}
      group by 1, 2
    )
    select d.day, a.id as account_id,
           coalesce(sum(m.amount) over (partition by a.id order by d.day), 0)::numeric(14,2) as balance
    from days d
    cross join ledger.account a
    left join moved m on m.account_id = a.id and m.day = d.day
    where a.user_id = ${userId} and a.closed_on is null ${accountId ? sql`and a.id = ${accountId}` : sql``}
    order by d.day, a.name
  `
}

/**
 * The day the declared history starts, or null when nothing is declared: what
 * an open-ended period starts from. An account taken over with money on it
 * starts on its opening day, before any movement.
 */
export async function firstDeclaredDay(sql: Executor, userId: string): Promise<CalendarDate | null> {
  const [row] = await sql<[{ day: CalendarDate | null }]>`
    select least(
      (select min(happened_on) from ledger.movement where user_id = ${userId}),
      (select min(opened_on) from ledger.account where user_id = ${userId} and opening_balance <> 0)
    ) as day
  `
  return row.day
}

/**
 * The window a curve of balances opens on: the month of `today`, from the first
 * declared day when it is later. Nothing declared gives the last day of the
 * month alone, and a history that starts after this month gives no day.
 */
export async function defaultWindow(
  sql: Executor,
  userId: string,
  today: CalendarDate,
): Promise<{ from: CalendarDate; to: CalendarDate }> {
  const month = monthOf(today)
  const [start, to] = [firstDayOf(month), endOfMonth(month)]
  const first = (await firstDeclaredDay(sql, userId)) ?? to
  return { from: first > start ? first : start, to }
}
