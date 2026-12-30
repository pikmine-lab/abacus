import type { CalendarDate } from '@abacus/kernel'
import type { Executor } from '@abacus/platform'
import { entries } from './balance.ts'

/**
 * What the open accounts of a person gained between two days, all together:
 * after the first, up to the last.
 *
 * The money of a cash entry counts as if it had not left its account: buying or
 * selling a holding changes nothing here, while a balance counts it.
 */
export async function changeBetween(
  sql: Executor,
  userId: string,
  { from, to }: { from: CalendarDate; to: CalendarDate },
): Promise<string> {
  const [row] = await sql<[{ change: string }]>`
    select coalesce(sum(e.amount), 0)::numeric(14,2) as change
    from (
      ${entries(sql, userId)}
      -- Each cash entry a second time, the other way round: it cancels out.
      union all
      select c.account_id, c.happened_on, -c.amount from ledger.cash_entry c where c.user_id = ${userId}
    ) e
    join ledger.account a on a.id = e.account_id
    where a.closed_on is null and e.day > ${from} and e.day <= ${to}
  `
  return row.change
}
