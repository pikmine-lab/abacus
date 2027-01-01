import type { CalendarDate, PeriodUnit } from '@abacus/kernel'
import { type Executor, Refusal } from '@abacus/platform'
import type { CommitmentKind, Direction, Judgment } from './vocabulary.ts'

/**
 * What the module keeps, as its readers get it: days as calendar days, amounts
 * as texts. What another module attaches to a commitment (the activity it
 * belongs to, the asset a plan buys, who owes a part of it) is not in it: it is
 * read there.
 *
 * The files of the module share what follows the readers too. index.ts exports
 * the readers alone.
 */
export interface Commitment {
  id: string
  kind: CommitmentKind
  direction: Direction
  label: string
  /** Who is paid, or who pays. None on an investment plan, which moves money between two accounts. */
  actorId: string | null
  /** The account it hits on the day it is read for. */
  accountId: string
  /** Investment plan only: the account it feeds. */
  targetAccountId: string | null
  categoryId: string | null
  cardId: string | null
  /** What one occurrence costs, in `currency`. On a financing, the next installment. */
  amount: string
  currency: string
  periodUnit: PeriodUnit
  periodCount: number
  nextDueOn: CalendarDate
  judgment: Judgment | null
  judgmentNote: string | null
  /** The day until which it cannot be cancelled. */
  engagedUntil: CalendarDate | null
  /** Financing only: how many installments it has, and what they add up to. */
  installmentsTotal: number | null
  totalAmount: string | null
  cancelledOn: CalendarDate | null
  /**
   * Financing only: the day its last installment was paid, once no line of its
   * schedule is due. Derived and never stored, because every write on a schedule
   * can close the plan or open it again.
   */
  settledOn: CalendarDate | null
  /** The next change of account already announced, after the day it is read for. */
  nextAccountMove: { accountId: string; effectiveOn: CalendarDate } | null
}

/** One line of the schedule of a financing: due until a movement settles it, then what that movement really paid. */
export interface Installment {
  id: string
  position: number
  dueOn: CalendarDate
  amount: string
  movementId: string | null
}

/** The day the commitment `c` was paid off: a financing with no line of its schedule left to pay, null otherwise. */
export function settledOn(sql: Executor) {
  return sql`
    select max(i.due_on) as settled_on from commitments.financing_installment i
    where i.commitment_id = c.id
    having bool_and(i.movement_id is not null)
  `
}

/**
 * The commitments as they stand on a day, to complete with a `where`: `c` is the
 * commitment, and `settled.settled_on` is null while it has something left to pay.
 *
 * The account in force is the last move announced on or before that day. Of two
 * for the same day the last one said counts: announcing a move again corrects it.
 */
export function commitmentsOn(sql: Executor, on: CalendarDate) {
  return sql`
    select c.id, c.kind, c.direction, c.label, c.actor_id, coalesce(moved.account_id, c.account_id) as account_id,
           c.target_account_id, c.category_id, c.card_id, c.amount, c.currency, c.period_unit, c.period_count,
           c.next_due_on, c.judgment, c.judgment_note, c.engaged_until, c.installments_total, c.total_amount,
           c.cancelled_on, settled.settled_on, moving.announced as next_account_move
    from commitments.commitment c
    left join lateral (
      select e.account_id from commitments.commitment_event e
      where e.commitment_id = c.id and e.type = 'account_changed' and e.occurred_on <= ${on}
      order by e.occurred_on desc, e.created_at desc limit 1
    ) moved on true
    left join lateral (
      select json_build_object('accountId', e.account_id, 'effectiveOn', e.occurred_on) as announced
      from commitments.commitment_event e
      where e.commitment_id = c.id and e.type = 'account_changed' and e.occurred_on > ${on}
      order by e.occurred_on, e.created_at limit 1
    ) moving on true
    left join lateral (${settledOn(sql)}) settled on true
  `
}

/** A commitment as it stands on a day. Refuses with `commitment_not_found`, in the same words for someone else's. */
export async function commitmentOf(
  sql: Executor,
  userId: string,
  id: string,
  on: CalendarDate,
): Promise<Commitment> {
  const [commitment] = await sql<Commitment[]>`
    ${commitmentsOn(sql, on)} where c.user_id = ${userId} and c.id = ${id}
  `
  if (!commitment) throw new Refusal('commitment_not_found', `No commitment ${id} for this user`)
  return commitment
}

/** Several commitments as they stand on a day, by id: what is missing or someone else's is left out. One query. */
export async function commitmentsOf(
  sql: Executor,
  userId: string,
  ids: readonly string[],
  on: CalendarDate,
): Promise<Map<string, Commitment>> {
  const rows = await sql<Commitment[]>`
    ${commitmentsOn(sql, on)} where c.user_id = ${userId} and c.id = any(${[...ids]})
  `
  return new Map(rows.map((commitment) => [commitment.id, commitment]))
}

/**
 * Every commitment of a person, those cancelled or paid off included: the money
 * received for one that has ended still counts in what it cost. It holds
 * nothing. One query, in no order.
 */
export async function commitmentIdsOf(sql: Executor, userId: string): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`select id from commitments.commitment where user_id = ${userId}`
  return rows.map(({ id }) => id)
}

/**
 * The same as `commitmentOf`, held until the transaction ends. Every gesture that
 * changes a commitment, its history or its schedule starts here: held first,
 * then read, so what a transaction it waited for wrote is seen, its history
 * included.
 */
export async function holdCommitment(
  tx: Executor,
  userId: string,
  id: string,
  on: CalendarDate,
): Promise<Commitment> {
  await tx`select from commitments.commitment where user_id = ${userId} and id = ${id} for update`
  return await commitmentOf(tx, userId, id, on)
}

/** How many commitments are charged to a card, cancelled or not: the card cannot leave them behind. */
export async function commitmentsOnCard(sql: Executor, cardId: string): Promise<number> {
  const [row] = await sql<[{ count: number }]>`
    select count(*)::int as count from commitments.commitment where card_id = ${cardId}
  `
  return row.count
}

/**
 * How many plans feed an account, cancelled or not: each says it feeds an investment
 * account, which the account has to stay. It holds nothing.
 */
export async function plansFeeding(sql: Executor, userId: string, accountId: string): Promise<number> {
  const [row] = await sql<[{ count: number }]>`
    select count(*)::int as count from commitments.commitment
    where user_id = ${userId} and target_account_id = ${accountId}
  `
  return row.count
}

/** Gives every commitment of an actor to another one, when the two turn out to be the same. */
export async function reassignActor(tx: Executor, userId: string, from: string, to: string): Promise<void> {
  await tx`
    update commitments.commitment set actor_id = ${to} where user_id = ${userId} and actor_id = ${from}
  `
}

/**
 * Writes on a financing what its schedule says: how many installments, what they
 * add up to, and the amount and the day of the next one. Every write on a
 * schedule ends here.
 *
 * The next installment is the oldest one still due, then the first in the order
 * of the contract. With nothing left to pay, the last amount and day known stay.
 */
export async function resyncFinancing(tx: Executor, commitmentId: string): Promise<void> {
  await tx`
    update commitments.commitment c
    set installments_total = plan.lines,
        total_amount = plan.total,
        amount = coalesce(next.amount, c.amount),
        next_due_on = coalesce(next.due_on, c.next_due_on),
        updated_at = now()
    from (
      select count(*)::int as lines, sum(amount) as total
      from commitments.financing_installment where commitment_id = ${commitmentId}
    ) plan
    left join (
      select amount, due_on from commitments.financing_installment
      where commitment_id = ${commitmentId} and movement_id is null
      order by due_on, position limit 1
    ) next on true
    where c.id = ${commitmentId} and c.kind = 'financing' and plan.lines > 0
  `
}

/*
 * What happened to a commitment, one function per event: each takes what its
 * event needs, and an event without it does not compile.
 */

export async function recordCreated(
  tx: Executor,
  commitmentId: string,
  { on, amount, currency }: { on: CalendarDate; amount: string; currency: string },
): Promise<void> {
  await tx`
    insert into commitments.commitment_event (commitment_id, occurred_on, type, amount, currency)
    values (${commitmentId}, ${on}, 'created', ${amount}, ${currency})
  `
}

export async function recordPriceChanged(
  tx: Executor,
  commitmentId: string,
  { on, amount, currency }: { on: CalendarDate; amount: string; currency: string },
): Promise<void> {
  await tx`
    insert into commitments.commitment_event (commitment_id, occurred_on, type, amount, currency)
    values (${commitmentId}, ${on}, 'price_changed', ${amount}, ${currency})
  `
}

export async function recordJudgmentChanged(
  tx: Executor,
  commitmentId: string,
  { on, judgment, note }: { on: CalendarDate; judgment: Judgment; note?: string | undefined },
): Promise<void> {
  await tx`
    insert into commitments.commitment_event (commitment_id, occurred_on, type, note)
    values (${commitmentId}, ${on}, 'judgment_changed', ${note ? `${judgment}: ${note}` : judgment})
  `
}

export async function recordAccountChanged(
  tx: Executor,
  commitmentId: string,
  { on, accountId }: { on: CalendarDate; accountId: string },
): Promise<void> {
  await tx`
    insert into commitments.commitment_event (commitment_id, occurred_on, type, account_id)
    values (${commitmentId}, ${on}, 'account_changed', ${accountId})
  `
}

export async function recordCancelled(
  tx: Executor,
  commitmentId: string,
  { on }: { on: CalendarDate },
): Promise<void> {
  await tx`
    insert into commitments.commitment_event (commitment_id, occurred_on, type)
    values (${commitmentId}, ${on}, 'cancelled')
  `
}
