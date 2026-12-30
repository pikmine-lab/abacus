import {
  addMonths,
  addPeriod,
  amountOf,
  type CalendarDate,
  currency as currencyOf,
  endOfMonth,
  money,
  monthOf,
  type PeriodUnit,
  round,
  subtract,
} from '@abacus/kernel'
import { cardOf, type LedgerMovement, type MovementInput, type RateNeed, rateNeedsOf } from '@abacus/ledger'
import { type Executor, Refusal } from '@abacus/platform'
import { recordPayment } from './payments.ts'
import {
  type Commitment,
  commitmentOf,
  commitmentsOn,
  holdCommitment,
  type Installment,
  recordPriceChanged,
} from './rows.ts'

/*
 * What a commitment owes next. A subscription or a plan is open-ended, so its
 * occurrences are counted from `next_due_on`. A financing has a written
 * schedule, so its lines are read, and its next occurrence is the oldest line
 * still due, then the first in the order of the contract: the list, the
 * confirmation, the next day and the rate to read all follow that one rule.
 */

/** The last day a calendar date can name: counting stops there instead of failing. */
const LAST_DAY = '9999-12-31' as CalendarDate

/** Every amount is kept to the cent, whatever its currency. */
const CENTS = currencyOf('EUR')

const cents = (amount: string) => amountOf(round(money(amount, CENTS)))

/** The same day one period later, or null past the end of the calendar. */
function periodAfter(day: CalendarDate, unit: PeriodUnit, count: number): CalendarDate | null {
  try {
    return addPeriod(day, unit, count)
  } catch (error) {
    if (error instanceof RangeError) return null
    throw error
  }
}

/** The next line a financing owes, if any is left. */
async function nextLine(sql: Executor, commitmentId: string): Promise<Installment | null> {
  const [line] = await sql<Installment[]>`
    select id, position, due_on, amount, movement_id from commitments.financing_installment
    where commitment_id = ${commitmentId} and movement_id is null
    order by due_on, position limit 1
  `
  return line ?? null
}

/** The occurrence the person has in front of them. Absent: the next one to settle. */
export interface OccurrenceSeen {
  dueOn?: CalendarDate | undefined
  installmentId?: string | undefined
}

/**
 * Refuses when what the person saw is not what comes next: `occurrence_settled`
 * for one already dealt with, `occurrence_not_next` for one that waits behind an
 * older one, both saying the day of the next. A line of a financing is told by
 * its id, which two lines due the same day need. `installment_not_found` refuses
 * a line the schedule no longer has.
 */
async function refuseAnotherThanNext(
  sql: Executor,
  commitmentId: string,
  next: { dueOn: CalendarDate; installmentId: string | null },
  seen: OccurrenceSeen,
): Promise<void> {
  const values = { nextDueOn: next.dueOn }
  const settled = () => new Refusal('occurrence_settled', 'This occurrence is already settled', values)
  const notNext = () => new Refusal('occurrence_not_next', 'An older occurrence is waiting', values)

  if (next.installmentId && seen.installmentId !== undefined) {
    if (seen.installmentId === next.installmentId) return
    const [line] = await sql<{ movementId: string | null }[]>`
      select movement_id from commitments.financing_installment
      where commitment_id = ${commitmentId} and id = ${seen.installmentId}
    `
    if (!line)
      throw new Refusal('installment_not_found', `No installment ${seen.installmentId} in this financing`)
    throw line.movementId ? settled() : notNext()
  }
  if (seen.dueOn === undefined || seen.dueOn === next.dueOn) return
  throw seen.dueOn < next.dueOn ? settled() : notNext()
}

/**
 * The rate the next occurrence converts at, to read before the transaction. A
 * placement moves euros between two accounts and converts nothing. Confirmed by
 * someone else meanwhile, the next occurrence is another one, whose rate is
 * then asked for by the refusal of the unread one.
 */
export async function occurrenceRateNeeds(
  sql: Executor,
  userId: string,
  id: string,
  said: { happenedOn?: CalendarDate | undefined; eurAmount?: string | undefined },
  _today: CalendarDate,
): Promise<RateNeed[]> {
  const [commitment] = await sql<Pick<Commitment, 'kind' | 'currency' | 'nextDueOn'>[]>`
    select kind, currency, next_due_on from commitments.commitment where user_id = ${userId} and id = ${id}
  `
  if (!commitment || commitment.currency === 'EUR' || commitment.kind === 'investment_plan') return []
  const line = commitment.kind === 'financing' ? await nextLine(sql, id) : null
  return rateNeedsOf({
    happenedOn: said.happenedOn ?? line?.dueOn ?? commitment.nextDueOn,
    currency: commitment.currency,
    ...(said.eurAmount !== undefined && { eurAmount: said.eurAmount }),
  })
}

export interface OccurrenceToConfirm {
  commitment: Commitment
  dueOn: CalendarDate
  /** Financing only: the line this occurrence settles. */
  installment: Installment | null
  /** What the occurrence was to be worth, in the currency of the commitment. */
  expected: string
  /** To pass to the ledger as it is. */
  movement: MovementInput
}

/**
 * Holds the commitment and says what confirming its next occurrence writes: the
 * movement, dated on the day it is due unless `happenedOn` says another, on the
 * account in force that day, billed to the card only when that card debits it.
 * A movement settling in another month than the one it is due in is said to be
 * about the month it is due in, a placement excepted: a transfer is about none.
 *
 * Refuses `commitment_not_found`, `cancelled`, `financing_settled`, what
 * `refuseAnotherThanNext` refuses, and `needs_quantity`: the quantity a plan
 * bought is the one thing that cannot be derived.
 */
export async function occurrenceToConfirm(
  tx: Executor,
  userId: string,
  id: string,
  said: OccurrenceSeen & {
    happenedOn?: CalendarDate | undefined
    amount?: string | undefined
    eurAmount?: string | undefined
    quantity?: string | undefined
  },
  today: CalendarDate,
): Promise<OccurrenceToConfirm> {
  const commitment = await holdCommitment(tx, userId, id, today)
  if (commitment.cancelledOn) throw new Refusal('cancelled', 'This commitment is cancelled')
  const financing = commitment.kind === 'financing'
  const installment = financing ? await nextLine(tx, id) : null
  if (financing && !installment)
    throw new Refusal('financing_settled', 'Every installment of this financing is already paid')

  const dueOn = installment?.dueOn ?? commitment.nextDueOn
  await refuseAnotherThanNext(tx, id, { dueOn, installmentId: installment?.id ?? null }, said)
  const plan = commitment.kind === 'investment_plan'
  if (plan && !(Number(said.quantity) > 0))
    throw new Refusal(
      'needs_quantity',
      'A scheduled placement buys at the price the order executed at, which no daily close reproduces: pass the quantity the broker shows',
    )

  const expected = installment?.amount ?? commitment.amount
  const happenedOn = said.happenedOn ?? dueOn
  // The account in force the day the money moved, not the one the commitment hits today.
  const { accountId } = await commitmentOf(tx, userId, id, happenedOn)
  const card = commitment.cardId ? await cardOf(tx, userId, commitment.cardId) : null
  const outgoing = commitment.direction === 'outgoing'
  const movement: MovementInput = {
    happenedOn,
    amount: said.amount ?? expected,
    ...(commitment.currency !== 'EUR' && { currency: commitment.currency }),
    ...(said.eurAmount !== undefined && { eurAmount: said.eurAmount }),
    ...(plan
      ? { sourceAccountId: accountId, targetAccountId: commitment.targetAccountId! }
      : outgoing
        ? { sourceAccountId: accountId, targetActorId: commitment.actorId! }
        : { sourceActorId: commitment.actorId!, targetAccountId: accountId }),
    ...(commitment.categoryId && { categoryId: commitment.categoryId }),
    ...(!plan && monthOf(dueOn) !== monthOf(happenedOn) && { accrualMonth: monthOf(dueOn) }),
    ...(card?.accountId === accountId && { cardId: card.id }),
  }
  return { commitment, dueOn, installment, expected, movement }
}

/**
 * Writes what the confirmed movement settles: its link to the commitment, then
 * the line it pays, or the next day of an open-ended commitment. A line says
 * from then on what was paid, and the day it was: the purchase day on a
 * deferred card. `usualFromNowOn` makes the confirmed amount the usual one, and
 * dates that change; a financing has none, its amounts are its lines.
 */
export async function recordOccurrence(
  tx: Executor,
  userId: string,
  occurrence: OccurrenceToConfirm,
  movement: LedgerMovement,
  said: {
    amount?: string | undefined
    usualFromNowOn?: boolean | undefined
    investedAmount?: string | undefined
  },
  _today: CalendarDate,
): Promise<{
  dueOn: CalendarDate
  expected: string
  differs: boolean
  /** The new amount became the usual one: never true of a financing. */
  usualChanged: boolean
  /** Plan only: what the purchase did not use of the amount moved. */
  leftInCash: string | null
  /** Null once a financing has nothing left to pay. */
  nextDueOn: CalendarDate | null
}> {
  const { commitment, installment, dueOn, expected } = occurrence
  const { id } = commitment
  const paid = cents(said.amount ?? expected)
  const paidOn = movement.purchasedOn ?? movement.happenedOn
  await recordPayment(tx, userId, id, movement.id)

  const usualChanged = !installment && said.usualFromNowOn === true && paid !== commitment.amount
  let nextDueOn: CalendarDate | null
  if (installment) {
    await tx`
      update commitments.financing_installment
      set movement_id = ${movement.id}, amount = ${paid}, due_on = ${paidOn}, updated_at = now()
      where id = ${installment.id}
    `
    nextDueOn = (await nextLine(tx, id))?.dueOn ?? null
  } else {
    nextDueOn = periodAfter(commitment.nextDueOn, commitment.periodUnit, commitment.periodCount) ?? LAST_DAY
  }
  // A settled financing keeps the day of its last line.
  await tx`
    update commitments.commitment
    set next_due_on = ${nextDueOn ?? dueOn}, amount = ${usualChanged ? paid : commitment.amount},
        updated_at = now()
    where id = ${id}
  `
  if (usualChanged)
    await recordPriceChanged(tx, id, { on: paidOn, amount: paid, currency: commitment.currency })

  const left =
    commitment.kind === 'investment_plan' && said.investedAmount !== undefined
      ? subtract(money(paid, CENTS), money(cents(said.investedAmount), CENTS))
      : null
  return {
    dueOn,
    expected,
    differs: paid !== expected,
    usualChanged,
    leftInCash: left && Number(amountOf(left)) > 0 ? amountOf(left) : null,
    nextDueOn,
  }
}

/**
 * Passes over an occurrence that will not happen: a paused service, a free
 * month. Refuses `commitment_not_found`, `cancelled`, `cannot_skip_financing`
 * (what a written schedule owes is paid, or the schedule is revised), and what
 * `refuseAnotherThanNext` refuses.
 */
export async function skipNextOccurrence(
  tx: Executor,
  userId: string,
  id: string,
  seen: OccurrenceSeen,
  today: CalendarDate,
): Promise<{ skippedOn: CalendarDate; nextDueOn: CalendarDate }> {
  const commitment = await holdCommitment(tx, userId, id, today)
  if (commitment.cancelledOn) throw new Refusal('cancelled', 'This commitment is cancelled')
  if (commitment.kind === 'financing')
    throw new Refusal(
      'cannot_skip_financing',
      'A financing installment is owed: confirm it, or close the financing',
    )
  const skippedOn = commitment.nextDueOn
  await refuseAnotherThanNext(tx, id, { dueOn: skippedOn, installmentId: null }, seen)
  const nextDueOn = periodAfter(skippedOn, commitment.periodUnit, commitment.periodCount) ?? LAST_DAY
  await tx`
    update commitments.commitment set next_due_on = ${nextDueOn}, updated_at = now() where id = ${id}
  `
  return { skippedOn, nextDueOn }
}

export interface PendingOccurrence {
  commitment: Commitment
  /** Financing only: the line of the schedule. */
  installmentId: string | null
  dueOn: CalendarDate
  amount: string
  currency: string
  /** The account in force on the day it is due. */
  accountId: string
  /** Investment plan only: the account it feeds. */
  targetAccountId: string | null
  /** Not due yet on the day asked for: listed so it can be confirmed early. */
  ahead: boolean
}

/**
 * The last day an occurrence may fall on and still be listed on a day: the end
 * of the period after the current one. A monthly or yearly occurrence is about a
 * calendar month, so that is the end of the next month; a weekly one has no
 * month, so it is the next span of weeks.
 */
function listingHorizon(until: CalendarDate, unit: PeriodUnit, count: number): CalendarDate {
  if (unit === 'week') return periodAfter(until, 'week', count) ?? LAST_DAY
  try {
    return endOfMonth(addMonths(monthOf(until), 1))
  } catch (error) {
    if (error instanceof RangeError) return LAST_DAY
    throw error
  }
}

/** The days an open-ended commitment falls on, from its next one to the horizon. */
function daysUpTo(commitment: Commitment, horizon: CalendarDate): CalendarDate[] {
  const days: CalendarDate[] = []
  let day: CalendarDate | null = commitment.nextDueOn
  // A day past the year 9999 no longer sorts as text: it is past every horizon.
  while (day && day.length === LAST_DAY.length && day <= horizon) {
    days.push(day)
    const next: CalendarDate | null = periodAfter(day, commitment.periodUnit, commitment.periodCount)
    day = next && next > day ? next : null
  }
  return days
}

const NAMES = new Intl.Collator('fr', { sensitivity: 'base', numeric: true })
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * What there is to decide on as of `until`: every occurrence that reached its
 * day and, for an open-ended commitment, those of the coming period, listed
 * ahead because it belongs to a period rather than to a day. A financing is
 * dated by contract and never listed before its day. Oldest first, then by
 * label and id.
 */
export async function pendingOccurrences(
  sql: Executor,
  userId: string,
  { today, until }: { today: CalendarDate; until: CalendarDate },
): Promise<PendingOccurrence[]> {
  const active = await sql<Commitment[]>`
    ${commitmentsOn(sql, today)}
    where c.user_id = ${userId} and c.cancelled_on is null and settled.settled_on is null
  `
  // Every account each commitment was on: the one it was declared on, then each move.
  const accounts = await sql<{ commitmentId: string; accountId: string; since: CalendarDate | null }[]>`
    select id as commitment_id, account_id, null::date as since, created_at
    from commitments.commitment where user_id = ${userId}
    union all
    select e.commitment_id, e.account_id, e.occurred_on as since, e.created_at
    from commitments.commitment_event e
    join commitments.commitment c on c.id = e.commitment_id
    where c.user_id = ${userId} and e.type = 'account_changed'
    order by since asc nulls first, created_at asc
  `
  const due = await sql<(Installment & { commitmentId: string })[]>`
    select i.commitment_id, i.id, i.position, i.due_on, i.amount, i.movement_id
    from commitments.financing_installment i
    join commitments.commitment c on c.id = i.commitment_id
    where c.user_id = ${userId} and i.movement_id is null and i.due_on <= ${until}
    order by i.due_on, i.position
  `
  const timelines = Map.groupBy(accounts, (period) => period.commitmentId)
  const lines = Map.groupBy(due, (line) => line.commitmentId)

  const pending = active.flatMap((commitment) => {
    const timeline = timelines.get(commitment.id)!
    const occurrence = (dueOn: CalendarDate, amount: string, installmentId: string | null) => ({
      commitment,
      installmentId,
      dueOn,
      amount,
      currency: commitment.currency,
      accountId: timeline.findLast((period) => period.since === null || period.since <= dueOn)!.accountId,
      targetAccountId: commitment.targetAccountId,
      ahead: dueOn > until,
    })
    if (commitment.kind === 'financing')
      return (lines.get(commitment.id) ?? []).map((line) => occurrence(line.dueOn, line.amount, line.id))
    const horizon = listingHorizon(until, commitment.periodUnit, commitment.periodCount)
    return daysUpTo(commitment, horizon).map((day) => occurrence(day, commitment.amount, null))
  })
  // Stable: two lines of one financing due the same day stay in the order of the contract.
  return pending.sort(
    (a, b) =>
      byText(a.dueOn, b.dueOn) ||
      NAMES.compare(a.commitment.label, b.commitment.label) ||
      byText(a.commitment.id, b.commitment.id),
  )
}
