import { abs, amountOf, type CalendarDate, compare, currency, money, round } from '@abacus/kernel'
import { type Executor, Refusal } from '@abacus/platform'
import { accountOf } from './rows.ts'

/**
 * Money that entered or left an account without a movement: the cash side of an
 * operation inside an investment account. It counts in the balance, and it is
 * neither an expense nor an income.
 *
 * Whoever records an entry keeps its id, and corrects or deletes it in the
 * transaction that corrects or deletes what it comes from. That one goes first
 * on a deletion: it points at the entry. No person ever names an entry, so an
 * id that finds nothing is a defect of the caller, not a refusal.
 */
export interface CashEntryInput {
  accountId: string
  happenedOn: CalendarDate
  /** Positive when the account receives, negative when it pays, never zero. */
  amount: string
}

/** The first amount too long for the column: it keeps ten digits before the point. */
const TOO_LARGE = '10000000000'

/** The entry as the table keeps it. Its amount is judged once rounded: half a cent may make it zero or too large. */
async function rowOf(tx: Executor, userId: string, input: CashEntryInput): Promise<CashEntryInput> {
  const account = await accountOf(tx, userId, input.accountId)
  const unit = currency(account.currency)
  const amount = round(money(input.amount, unit))
  const size = abs(amount)
  if (compare(size, money('0', unit)) === 0 || compare(size, money(TOO_LARGE, unit)) >= 0)
    throw new Refusal('bad_amount', 'A cash entry moves at least a cent, and ten digits of euros at most')
  return { accountId: account.id, happenedOn: input.happenedOn, amount: amountOf(amount) }
}

/** Gives the id of the entry. Refuses with `account_not_found` and `bad_amount`. */
export async function recordCashEntry(tx: Executor, userId: string, input: CashEntryInput): Promise<string> {
  const { accountId, happenedOn, amount } = await rowOf(tx, userId, input)
  const [entry] = await tx<[{ id: string }]>`
    insert into ledger.cash_entry (user_id, account_id, happened_on, amount)
    values (${userId}, ${accountId}, ${happenedOn}, ${amount})
    returning id
  `
  return entry.id
}

/** Replaces the whole entry. Refuses with `account_not_found` and `bad_amount`. */
export async function correctCashEntry(
  tx: Executor,
  userId: string,
  id: string,
  input: CashEntryInput,
): Promise<void> {
  const { accountId, happenedOn, amount } = await rowOf(tx, userId, input)
  const { count } = await tx`
    update ledger.cash_entry
    set account_id = ${accountId}, happened_on = ${happenedOn}, amount = ${amount}, updated_at = now()
    where user_id = ${userId} and id = ${id}
  `
  if (!count) throw missing(id)
}

export async function deleteCashEntry(tx: Executor, userId: string, id: string): Promise<void> {
  const { count } = await tx`delete from ledger.cash_entry where user_id = ${userId} and id = ${id}`
  if (!count) throw missing(id)
}

function missing(id: string): Error {
  return new Error(`No cash entry ${id} for this user`)
}
