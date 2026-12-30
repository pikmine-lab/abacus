import { addMonths, type CalendarDate, endOfMonth, firstDayOf, monthOf } from '@abacus/kernel'
import { type Executor, Refusal } from '@abacus/platform'
import { isValidOn, monthStart } from './calendar.ts'
import { claim, holds } from './names.ts'
import { accountOf, type Card, cardOf } from './rows.ts'
import { pendingStatements, replacePending, type Statement } from './statements.ts'
import { DAY_SHIFTS, type DayShift, DEBIT_MODES, type DebitMode } from './vocabulary.ts'

/**
 * A payment card, declared so that a movement can say what paid it. The card
 * never carries its number: its name is how the person tells it apart.
 *
 * A deferred card is what the model needs to know about: its purchases leave
 * the account on a later day, all at once, and a movement dated on its
 * purchase day would lower the balance before the bank does. So the card
 * carries its schedule, and its purchases are grouped in statements (see
 * statements.ts).
 *
 * A card debits an open current account, never a savings or an investment one. It
 * has no closing: its expiry month says when it stops working, and a purchase
 * dated after it is refused, which is what makes a renewal get typed in.
 */
export interface CardInput {
  name: string
  accountId: string
  /** The month printed on the card, "YYYY-MM". */
  expiryMonth: string
  debitMode: DebitMode
  /** Deferred only: days of the month (31 reads "end of month") and their way off a weekend. */
  statementDay?: number
  statementShift?: DayShift
  debitDay?: number
  debitShift?: DayShift
}

/** What a correction may touch; anything absent keeps its current value. */
export type CardEdit = Partial<CardInput>

/** A card, what it still owes its account and what it paid. */
export interface CardState extends Card {
  /** The statements with no debit day stated yet, oldest cycle first. */
  pending: Statement[]
  /** What those add up to: bought, and still on the account. */
  owed: string
  /** By the day of each purchase, whatever day the bank debits it, net of what merchants gave back. */
  paidThisMonth: string
  /** The debit expected of the oldest statement that waits. */
  nextDebitOn: CalendarDate | null
  expired: boolean
  /** Works today, and no longer after next month. */
  expiring: boolean
}

type Schedule = Pick<Card, 'debitMode' | 'statementDay' | 'statementShift' | 'debitDay' | 'debitShift'>

/** The schedule a mode calls for: all four fields on a deferred card, none on an immediate one. */
function checkSchedule({ debitMode, statementDay, statementShift, debitDay, debitShift }: Schedule): void {
  if (!DEBIT_MODES.includes(debitMode))
    throw new Refusal('invalid_input', `"${debitMode}" is not a debit mode: ${DEBIT_MODES.join(' or ')}`)
  const days = [statementDay, debitDay].filter((day) => day !== null)
  const shifts = [statementShift, debitShift].filter((shift) => shift !== null)
  const given = days.length + shifts.length
  if (debitMode === 'immediate') {
    if (given > 0)
      throw new Refusal(
        'schedule_on_immediate',
        'An immediate-debit card debits each purchase on its day: it has no cut-off or debit day',
      )
    return
  }
  if (given < 4)
    throw new Refusal(
      'deferred_needs_schedule',
      'A deferred-debit card needs its cut-off day and its debit day, each with its way off a weekend',
    )
  for (const day of days)
    if (!Number.isInteger(day) || day < 1 || day > 31)
      throw new Refusal(
        'bad_card_day',
        `${day} is not a day of the month: give 1 to 31 (31 is the month's end)`,
      )
  for (const shift of shifts)
    if (!DAY_SHIFTS.includes(shift))
      throw new Refusal('bad_card_shift', `"${shift}" is not a weekend rule: none, previous or next`)
}

async function requirePaymentAccount(tx: Executor, userId: string, accountId: string): Promise<void> {
  const account = await accountOf(tx, userId, accountId)
  if (account.behavior !== 'payment')
    throw new Refusal(
      'card_needs_payment_account',
      `"${account.name}" is not a current account: a card debits a current account`,
    )
  if (account.closedOn)
    throw new Refusal('account_closed', `"${account.name}" is closed: reopen it before writing to it`)
}

const named = (sql: Executor, userId: string, name: string) => sql<{ id: string }[]>`
  select id from ledger.card where user_id = ${userId} and ${holds(sql, 'name', name)}
`

const taken = (name: string) => new Refusal('card_exists', `A card already uses the name "${name}"`)

/**
 * Refuses a schedule that does not go with the mode, an account that is not an
 * open current one, a month that is none, and a name already taken.
 */
export async function createCard(tx: Executor, userId: string, input: CardInput): Promise<Card> {
  const { name, accountId, debitMode } = input
  const schedule = {
    statementDay: input.statementDay ?? null,
    statementShift: input.statementShift ?? null,
    debitDay: input.debitDay ?? null,
    debitShift: input.debitShift ?? null,
  }
  checkSchedule({ debitMode, ...schedule })
  await requirePaymentAccount(tx, userId, accountId)
  const expiryMonth = monthStart(input.expiryMonth)
  const [card] = await claim(
    taken(name),
    named(tx, userId, name),
    null,
    () => tx<[{ id: string }]>`
      insert into ledger.card (user_id, name, account_id, expiry_month, debit_mode,
                               statement_day, statement_shift, debit_day, debit_shift)
      values (${userId}, ${name}, ${accountId}, ${expiryMonth}, ${debitMode},
              ${schedule.statementDay}, ${schedule.statementShift}, ${schedule.debitDay}, ${schedule.debitShift})
      returning id
    `,
  )
  return await cardOf(tx, userId, card.id)
}

/** How many movements a card paid, or was credited back. */
async function movementsOn(tx: Executor, cardId: string): Promise<number> {
  const [row] = await tx<[{ count: number }]>`
    select count(*)::int as count from ledger.movement where card_id = ${cardId}
  `
  return row.count
}

/**
 * Corrects a card. Its account only changes while nothing names the card
 * (`card_in_use`): the movements it paid left the account it was on, and a card
 * moved elsewhere would contradict them. `usedBy` is what other modules bill to it.
 *
 * A new schedule, or a new mode, moves the purchases still waiting for their
 * debit onto the statements the card now gives: a schedule typed wrongly would
 * otherwise keep them in the wrong cycle.
 */
export async function editCard(
  tx: Executor,
  userId: string,
  id: string,
  input: CardEdit,
  usedBy: { commitments: number },
): Promise<Card> {
  // Held before it is read, or what another correction says meanwhile would be
  // written over. No stronger than the update below: a purchase being declared
  // names the card while it holds a statement that this correction may need.
  await tx`select from ledger.card where user_id = ${userId} and id = ${id} for no key update`
  const card = await cardOf(tx, userId, id)
  const debitMode = input.debitMode ?? card.debitMode
  // Switching mode replaces the schedule rather than merging into it: an
  // immediate card keeps none, a deferred one states the four fields anew.
  const kept = debitMode === card.debitMode ? card : null
  const schedule = {
    statementDay: input.statementDay ?? kept?.statementDay ?? null,
    statementShift: input.statementShift ?? kept?.statementShift ?? null,
    debitDay: input.debitDay ?? kept?.debitDay ?? null,
    debitShift: input.debitShift ?? kept?.debitShift ?? null,
  }
  checkSchedule({ debitMode, ...schedule })
  const accountId = input.accountId ?? card.accountId
  if (accountId !== card.accountId) {
    await requirePaymentAccount(tx, userId, accountId)
    const movements = await movementsOn(tx, id)
    if (movements + usedBy.commitments > 0)
      throw new Refusal(
        'card_in_use',
        `"${card.name}" already paid ${movements} movement(s) and bills ${usedBy.commitments} commitment(s): its account cannot change`,
      )
  }
  const name = input.name ?? card.name
  const expiryMonth = input.expiryMonth === undefined ? card.expiryMonth : monthStart(input.expiryMonth)
  await claim(
    taken(name),
    named(tx, userId, name),
    id,
    () => tx`
      update ledger.card
      set name = ${name}, account_id = ${accountId}, expiry_month = ${expiryMonth}, debit_mode = ${debitMode},
          statement_day = ${schedule.statementDay}, statement_shift = ${schedule.statementShift},
          debit_day = ${schedule.debitDay}, debit_shift = ${schedule.debitShift}, updated_at = now()
      where user_id = ${userId} and id = ${id}
    `,
  )
  const corrected = await cardOf(tx, userId, id)
  // A rename or a new expiry leaves every purchase where it is.
  const rescheduled = (
    ['debitMode', 'statementDay', 'statementShift', 'debitDay', 'debitShift'] as const
  ).some((key) => corrected[key] !== card[key])
  if (rescheduled) await replacePending(tx, corrected)
  return corrected
}

/**
 * Removes a card nothing names. Once a movement says it was paid with it, the
 * card is part of why that movement is dated where it is, and removing it would
 * leave the date unexplained: it stays, its expiry saying it no longer works.
 */
export async function deleteCard(
  tx: Executor,
  userId: string,
  id: string,
  usedBy: { commitments: number },
): Promise<void> {
  const card = await cardOf(tx, userId, id)
  const movements = await movementsOn(tx, id)
  if (movements + usedBy.commitments > 0)
    throw new Refusal(
      'card_in_use',
      `"${card.name}" paid ${movements} movement(s) and bills ${usedBy.commitments} commitment(s): it cannot be deleted`,
    )
  await tx`delete from ledger.card where user_id = ${userId} and id = ${id}`
}

/**
 * The cards of a user, by name. What a deferred card has bought and the bank
 * has not taken is still on the account, which is exactly what its balance says.
 */
export async function listCards(sql: Executor, userId: string, today: CalendarDate): Promise<CardState[]> {
  const month = monthOf(today)
  const [cards, pending] = await Promise.all([
    sql<(Card & { owed: string; paidThisMonth: string })[]>`
      select c.id, c.user_id, c.name, c.account_id, c.expiry_month, c.debit_mode,
             c.statement_day, c.statement_shift, c.debit_day, c.debit_shift,
             coalesce(sum(p.paid) filter (where p.waiting), 0)::numeric(14,2) as owed,
             coalesce(sum(p.paid) filter (where p.bought_on between ${firstDayOf(month)} and ${endOfMonth(month)}), 0)::numeric(14,2)
               as paid_this_month
      from ledger.card c
      left join lateral (
        select case when m.source_account_id is not null then m.amount else -m.amount end as paid,
               coalesce(m.purchased_on, m.happened_on) as bought_on,
               s.id is not null and s.debited_on is null as waiting
        from ledger.movement m
        left join ledger.card_statement s on s.id = m.card_statement_id
        where m.card_id = c.id
      ) p on true
      where c.user_id = ${userId}
      group by c.id
      order by c.name
    `,
    pendingStatements(sql, userId),
  ])
  return cards.map((card) => {
    const waiting = pending.filter((statement) => statement.cardId === card.id)
    const expired = !isValidOn(card, today)
    return {
      ...card,
      pending: waiting,
      nextDebitOn: waiting[0]?.dueOn ?? null,
      expired,
      expiring: !expired && monthOf(card.expiryMonth) <= addMonths(month, 1),
    }
  })
}
