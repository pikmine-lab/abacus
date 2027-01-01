import type { CalendarDate } from '@abacus/kernel'
import type { Executor } from '@abacus/platform'
import { entries } from './balance.ts'

/**
 * What was put into an account: its balance, as if no cash entry had ever moved
 * it. What an investment account is worth beyond that is what it earned, so its
 * opening counts as money put in, on its day, and never as a gain.
 *
 * Both reads below take it from the entries a balance is made of, and give what
 * they say, whatever the account:
 *
 * - A transfer counts on its day. One dated later than the day asked for is not
 *   put in yet.
 * - A purchase on a deferred card counts on the day of its statement, and not
 *   at all before the statement has one.
 * - A closed account keeps what was put into it, and a ghost movement counts.
 * - A movement from an account to itself puts nothing in.
 */

/** The entries of these accounts: `account_id`, `day`, the `amount` they move, and what of it was `contributed`. */
const flows = (sql: Executor, userId: string, accountIds: readonly string[]) => sql`
  select e.account_id, e.day, e.amount, e.amount as contributed
  from (${entries(sql, userId)}) e
  where e.account_id = any(${[...accountIds]}::uuid[])
  -- Each cash entry a second time, the other way round: it contributes nothing.
  union all
  select c.account_id, c.happened_on, 0, -c.amount
  from ledger.cash_entry c
  where c.user_id = ${userId} and c.account_id = any(${[...accountIds]}::uuid[])
`

/**
 * What had been put into each of these accounts on that day; one that is
 * missing or someone else's is left out. `9999-12-31` counts everything
 * declared, what is still to come included.
 */
export async function contributionsOn(
  sql: Executor,
  userId: string,
  on: CalendarDate,
  accountIds: readonly string[],
): Promise<Map<string, string>> {
  const rows = await sql<{ id: string; contributed: string }[]>`
    select a.id, coalesce(f.contributed, 0)::numeric(14,2) as contributed
    from ledger.account a
    left join (
      select account_id, sum(contributed) as contributed
      from (${flows(sql, userId, accountIds)}) entry
      where day <= ${on}
      group by account_id
    ) f on f.account_id = a.id
    where a.user_id = ${userId} and a.id = any(${[...accountIds]}::uuid[])
  `
  return new Map(rows.map((row) => [row.id, row.contributed]))
}

/**
 * What these accounts held together, and what had been put into them, on each
 * day of the window: one point per day, in order, the days before they hold
 * anything included. One that is missing or someone else's adds nothing. A
 * window that ends before it starts has no day.
 */
export async function contributionSeries(
  sql: Executor,
  userId: string,
  window: { from: CalendarDate; to: CalendarDate },
  accountIds: readonly string[],
): Promise<{ day: CalendarDate; balance: string; contributed: string }[]> {
  return await sql<{ day: CalendarDate; balance: string; contributed: string }[]>`
    with days as (
      select generate_series(${window.from}::date, ${window.to}::date, interval '1 day')::date as day
    ),
    -- What came before the window is what its first day starts from.
    moved as (
      select greatest(day, ${window.from}::date) as day, sum(amount) as amount, sum(contributed) as contributed
      from (${flows(sql, userId, accountIds)}) entry
      where day <= ${window.to}::date
      group by 1
    )
    select d.day,
           coalesce(sum(m.amount) over (order by d.day), 0)::numeric(14,2) as balance,
           coalesce(sum(m.contributed) over (order by d.day), 0)::numeric(14,2) as contributed
    from days d
    left join moved m on m.day = d.day
    order by d.day
  `
}
