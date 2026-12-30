import type { CalendarDate } from '@abacus/kernel'
import { type Executor, Refusal } from '@abacus/platform'
import { type CardSchedule, cycleOf } from './calendar.ts'
import type { Card } from './rows.ts'

/**
 * The statements of deferred cards: one per cycle, grouping the purchases the
 * bank debits in one go. A purchase is dated on its statement: on the debit the
 * schedule expects until the person states the day the bank really took it, and
 * no balance counts it before. A statement exists as long as a purchase sits on
 * it: the first one creates it, the last one gone takes it away.
 */
export interface Statement {
  id: string
  cardId: string
  /** The day that closes the cycle, which is what identifies it on its card. */
  cutOffOn: CalendarDate
  /** The debit the schedule of the card expects. */
  dueOn: CalendarDate
  /** The day the bank debited it, as the person stated it. */
  debitedOn: CalendarDate | null
  /** What its purchases add up to, net of what merchants gave back. */
  amount: string
  purchases: number
}

/** Where a purchase sits, and the day that dates it. */
export interface Placement {
  statementId: string | null
  /** The day of the purchase, when it is not the day the money moves. */
  purchasedOn: CalendarDate | null
  happenedOn: CalendarDate
}

/** The four fields of a deferred card, or null on a card that debits each purchase on its day. */
export function scheduleOf(card: Card): CardSchedule | null {
  const { statementDay, statementShift, debitDay, debitShift } = card
  if (card.debitMode === 'immediate') return null
  if (statementDay === null || statementShift === null || debitDay === null || debitShift === null)
    throw new Error(`The deferred card ${card.id} has no whole schedule`)
  return { statementDay, statementShift, debitDay, debitShift }
}

/**
 * Where a card puts what it paid on a day. The statement of the cycle is
 * created with its first purchase. While no debit was stated its expected day
 * follows the schedule, so a corrected schedule moves it; a stated one is left
 * as the bank said. Its row stays locked until the transaction ends: a debit
 * stated meanwhile waits, then moves this purchase too.
 */
export async function placeOnCard(tx: Executor, card: Card, purchasedOn: CalendarDate): Promise<Placement> {
  const schedule = scheduleOf(card)
  if (!schedule) return { statementId: null, purchasedOn: null, happenedOn: purchasedOn }
  const { cutOffOn, dueOn } = cycleOf(schedule, purchasedOn)
  const [statement] = await tx<[{ id: string; happenedOn: CalendarDate }]>`
    insert into ledger.card_statement as s (card_id, cut_off_on, due_on)
    values (${card.id}, ${cutOffOn}, ${dueOn})
    on conflict (card_id, cut_off_on) do update
      set due_on = case when s.debited_on is null then excluded.due_on else s.due_on end
    returning id, coalesce(debited_on, due_on) as happened_on
  `
  return { statementId: statement.id, purchasedOn, happenedOn: statement.happenedOn }
}

/** A statement nothing sits on any more says nothing: it goes. */
export async function dropEmptyStatements(tx: Executor, cardId: string): Promise<void> {
  await tx`
    delete from ledger.card_statement s
    where s.card_id = ${cardId}
      and not exists (select 1 from ledger.movement m where m.card_statement_id = s.id)
  `
}

/**
 * Moves every purchase still waiting for its debit where its card now puts it:
 * on another statement, or back to its own day when the card no longer defers.
 * A statement whose debit was stated keeps its purchases, since the bank has
 * said when it happened.
 */
export async function replacePending(tx: Executor, card: Card): Promise<void> {
  // Before their statements, and before they are read: one of them may be moving to another day.
  await tx`
    select from ledger.movement
    where card_id = ${card.id} and card_statement_id is not null
    order by id for no key update
  `
  const purchases = await tx<{ id: string; purchasedOn: CalendarDate }[]>`
    select m.id, m.purchased_on
    from ledger.movement m
    join ledger.card_statement s on s.id = m.card_statement_id
    where m.card_id = ${card.id} and s.debited_on is null
  `
  for (const purchase of purchases) {
    const { statementId, purchasedOn, happenedOn } = await placeOnCard(tx, card, purchase.purchasedOn)
    await tx`
      update ledger.movement
      set card_statement_id = ${statementId}, purchased_on = ${purchasedOn}, happened_on = ${happenedOn},
          updated_at = now()
      where id = ${purchase.id}
    `
  }
  await dropEmptyStatements(tx, card.id)
}

/** The statements of a user with their totals, most recent cycle first: of one card, one of them, or all that wait. */
async function statementsOf(
  sql: Executor,
  userId: string,
  only: { cardId: string } | { id: string } | 'pending',
): Promise<Statement[]> {
  const which =
    only === 'pending'
      ? sql`s.debited_on is null`
      : 'id' in only
        ? sql`s.id = ${only.id}`
        : sql`s.card_id = ${only.cardId}`
  return await sql<Statement[]>`
    select s.id, s.card_id, s.cut_off_on, s.due_on, s.debited_on,
           coalesce(sum(case when m.source_account_id is not null then m.amount else -m.amount end), 0)::numeric(14,2) as amount,
           count(m.id)::int as purchases
    from ledger.card_statement s
    join ledger.card c on c.id = s.card_id
    left join ledger.movement m on m.card_statement_id = s.id
    where c.user_id = ${userId} and ${which}
    group by s.id
    order by s.cut_off_on desc
  `
}

/** Every statement of a card, most recent cycle first; none for a card that is someone else's. */
export async function cardStatements(sql: Executor, userId: string, cardId: string): Promise<Statement[]> {
  return [...(await statementsOf(sql, userId, { cardId }))]
}

/** The statements that still wait for their debit, on every card, oldest cycle first. */
export async function pendingStatements(sql: Executor, userId: string): Promise<Statement[]> {
  return (await statementsOf(sql, userId, 'pending')).toReversed()
}

/**
 * States the day the bank debited a statement, which moves every purchase of
 * its cycle onto that day and into the balances. Stated again, it corrects the
 * day; null takes the statement back to waiting, off the balances again.
 *
 * Only a day the debit can have happened on: not before the cut-off that
 * closes the cycle (`statement_debit_before_cut_off`), and not after `today`
 * (`statement_debit_ahead`), since what is stated is a debit the bank has made.
 * What was debited is not asked: it is the sum of the purchases, and a total
 * that disagrees with the bank's means a purchase to correct.
 */
export async function confirmStatement(
  tx: Executor,
  userId: string,
  id: string,
  debitedOn: CalendarDate | null,
  today: CalendarDate,
): Promise<Statement> {
  const [statement] = await tx<{ cutOffOn: CalendarDate; cardName: string }[]>`
    select s.cut_off_on, c.name as card_name
    from ledger.card_statement s join ledger.card c on c.id = s.card_id
    where s.id = ${id} and c.user_id = ${userId}
  `
  const missing = () => new Refusal('statement_not_found', `No card statement ${id} for this user`)
  if (!statement) throw missing()
  if (debitedOn !== null && debitedOn > today)
    throw new Refusal(
      'statement_debit_ahead',
      `${debitedOn} has not come yet: a statement is validated once the bank has debited it`,
    )
  if (debitedOn !== null && debitedOn < statement.cutOffOn)
    throw new Refusal(
      'statement_debit_before_cut_off',
      `The cycle of "${statement.cardName}" closes on ${statement.cutOffOn}: it cannot be debited before`,
    )
  // Before the statement: a purchase being corrected may be waiting for it.
  await tx`select from ledger.movement where card_statement_id = ${id} order by id for no key update`
  await tx`update ledger.card_statement set debited_on = ${debitedOn}, updated_at = now() where id = ${id}`
  await tx`
    update ledger.movement m
    set happened_on = coalesce(s.debited_on, s.due_on), updated_at = now()
    from ledger.card_statement s
    where s.id = ${id} and m.card_statement_id = s.id
  `
  const [confirmed] = await statementsOf(tx, userId, { id })
  if (!confirmed) throw missing()
  return confirmed
}
