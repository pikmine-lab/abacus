import {
  type Commitment,
  commitmentOf,
  defaultSchedule,
  financingPaidBy,
  financingSchedule,
  MAX_INSTALLMENTS,
  MAX_PERIODS,
  PERIOD_UNITS,
} from '@abacus/commitments'
import {
  add,
  amountOf,
  type CalendarDate,
  compare,
  type Money,
  type PeriodUnit,
  parseCalendarDate,
  proportion,
  round,
  subtract,
} from '@abacus/kernel'
import { actorOf, holdMovements, type LedgerMovement } from '@abacus/ledger'
import { type Executor, Refusal } from '@abacus/platform'
import { NOTHING, read, wholeCents } from './cents.ts'
import { holdShares, type PlanLine, plansOf, type ShareState, shareOf, sharesOn } from './rows.ts'

/**
 * Who owes what of an expense or of a commitment, when they said they would pay it
 * back, and what ends it.
 *
 * - Only an expense is owed back, or a commitment whose occurrences are expenses:
 *   a transfer moves the person's own money, and an income is not owed.
 * - A person owes once on the same thing, and the shares of one thing never add up
 *   to more than it cost: what they leave is the payer's own part.
 * - What came back is a fact. A share is never lowered below it, and stating a list
 *   again never drops a share it came back on: `removeShare` does, by name.
 * - The amount of a share and its plan say the same thing: one that is planned
 *   changes once its plan is dropped.
 *
 * Shares may have been recorded above what their expense cost. They stay readable
 * and correctable: what they add up to is checked when they take more than they
 * did, or when what they are owed on costs less than it did.
 *
 * Whoever calls holds the expense or the commitment first, and with it the list of
 * its shares and their amounts. What came back on a share and its plan are only
 * certain once the share is held, which is done here, last.
 */

/** Who owes a part of what was paid, and how much: in euros on an expense. */
export interface SharesSaid {
  debtorActorId: string
  amount: string
}

type Said = SharesSaid & { perOccurrence?: boolean }

const PLAIN_DECIMAL = /^-?\d+(\.\d+)?$/

/** An amount as it was said, exact; null for what is no amount. */
const said = (amount: string): Money | null => (PLAIN_DECIMAL.test(amount) ? read(amount) : null)

/** What some amounts add up to, each rounded as its column keeps it. */
const totalOf = (shares: readonly { amount: string }[]): Money =>
  shares.reduce((total, { amount }) => add(total, round(read(amount))), NOTHING)

/** Owing on each occurrence and owing on the total are two different promises: one never becomes the other. */
const promiseOf = ({ debtorActorId, perOccurrence = false }: Said) => `${debtorActorId}:${perOccurrence}`

async function requireDebtors(tx: Executor, userId: string, shares: readonly SharesSaid[]): Promise<void> {
  for (const { debtorActorId } of shares) if (debtorActorId) await actorOf(tx, userId, debtorActorId)
}

/** What each share has to be, whatever it is owed on. */
function requireShares(shares: readonly SharesSaid[]): void {
  const debtors = new Set<string>()
  for (const { debtorActorId, amount } of shares) {
    if (!debtorActorId) throw new Refusal('advance_needs_actor', 'A share needs the actor who owes it')
    const owed = said(amount)
    if (!owed) throw new Refusal('advance_needs_amount', 'A share needs the amount expected back')
    if (compare(owed, NOTHING) <= 0)
      throw new Refusal('advance_amount_invalid', 'The amount expected back is above zero')
    if (debtors.has(debtorActorId))
      throw new Refusal(
        'share_debtor_repeated',
        'The same person is listed twice: what they owe is one share, the sum of both',
      )
    debtors.add(debtorActorId)
  }
}

function requireWithin(shares: readonly SharesSaid[], cost: Money, of: string): void {
  const owed = totalOf(shares)
  if (compare(owed, cost) > 0)
    throw new Refusal(
      'advance_amount_too_large',
      `The shares expected back (${amountOf(owed)}) cannot exceed ${of} (${amountOf(cost)})`,
    )
}

/** Whether one of these shares is new, or above what is recorded. */
function takesMore(shares: readonly Said[], recorded: readonly ShareState[]): boolean {
  const before = new Map(recorded.map((share) => [promiseOf(share), read(share.amount)]))
  return shares.some((share) => {
    const [owed, was] = [said(share.amount), before.get(promiseOf(share))]
    return !owed || !was || compare(owed, was) > 0
  })
}

/** What the claims on the total of a financing leave of one of its installments: each takes the same part of all of them. */
function leftOf(installment: Money, claimed: Money, total: Money): Money {
  return proportion(installment, wholeCents(subtract(total, claimed)), wholeCents(total))
}

/**
 * What the shares of an expense can take of it: all of it, unless it paid an
 * installment of a financing owed on its total. Who owes on the total pays that
 * part back there, and never a second time here.
 */
async function claimableOf(tx: Executor, userId: string, movement: LedgerMovement): Promise<Money> {
  const amount = read(movement.amount)
  // The account it hits is not read here, so any day gives the same answer.
  const financing = await financingPaidBy(tx, userId, movement.id, movement.happenedOn)
  if (!financing) return amount
  const shares = await sharesOn(tx, userId, { commitmentIds: [financing.id] })
  const claimed = totalOf(shares.filter(({ perOccurrence }) => !perOccurrence))
  return leftOf(amount, claimed, read(financing.totalAmount!))
}

/** An amount as its column keeps it, or null when it rounds to nothing. */
function kept(amount: Money): string | null {
  const cents = round(amount)
  return compare(cents, NOTHING) > 0 ? amountOf(cents) : null
}

/** What a share is recorded at. A cent at least: what rounds to less was above zero, and is refused here. */
function recordedAt(amount: string): string {
  const cents = kept(read(amount))
  if (!cents)
    throw new Refusal('advance_amount_invalid', 'The amount expected back is at least a cent, once rounded')
  return cents
}

/**
 * Makes the shares recorded on one thing those of a list, matched by who owes them:
 * one that stays keeps what came back on it and its plan. They are held before
 * either is read: a refund or a plan written meanwhile would go unseen.
 */
async function restate(
  tx: Executor,
  userId: string,
  on: { movementId: string } | { commitmentId: string },
  shares: readonly Said[],
): Promise<void> {
  const recorded = await holdShares(
    tx,
    userId,
    'movementId' in on ? { movementIds: [on.movementId] } : { commitmentIds: [on.commitmentId] },
  )
  const named = new Set(shares.map(promiseOf))
  const dropped = recorded.filter((share) => !named.has(promiseOf(share)))
  if (dropped.some(({ refunded }) => compare(read(refunded), NOTHING) > 0))
    throw new Refusal(
      'advance_has_refund',
      'A refund is already linked to this share: remove the share by name to turn its refunds back into incomes',
    )
  // Before any is added: a person who changes what they owe on never has two shares.
  if (dropped.length > 0)
    await tx`delete from recoveries.advance_share where id = any(${dropped.map(({ id }) => id)})`

  const before = new Map(recorded.map((share) => [promiseOf(share), share]))
  const plans = await plansOf(
    tx,
    userId,
    recorded.map(({ id }) => id),
  )
  // One at a time: they are read back in the order of the clock when each was written.
  for (const share of shares) {
    const existing = before.get(promiseOf(share))
    if (!existing) {
      const { debtorActorId, perOccurrence = false } = share
      await tx`
        insert into recoveries.advance_share
        ${tx({ userId, ...on, perOccurrence, debtorActorId, amount: recordedAt(share.amount) })}
      `
      continue
    }
    const amount = read(share.amount)
    if (compare(amount, read(existing.amount)) === 0) continue
    if (compare(amount, read(existing.refunded)) < 0)
      throw new Refusal(
        'advance_below_refunds',
        `The amount expected back cannot be lower than the ${existing.refunded} already refunded`,
      )
    if (plans.has(existing.id))
      throw new Refusal(
        'share_has_schedule',
        'This share has a repayment plan adding up to its amount: restate the plan with the new amount',
      )
    await tx`
      update recoveries.advance_share set amount = ${recordedAt(share.amount)}, updated_at = now()
      where id = ${existing.id}
    `
  }
}

/**
 * States who owes what of an expense, whole: a person kept keeps what they paid back
 * and their plan, one left out owes nothing any more. Left out, nothing is stated,
 * and the shares recorded are held against what the expense became.
 *
 * `before` is what the movement was, on a correction. Without it, all is checked.
 *
 * Refuses, in this order, with `advance_is_expense`, `actor_not_found`, what a share
 * cannot be (`advance_needs_actor`, `advance_needs_amount`, `advance_amount_invalid`,
 * `share_debtor_repeated`), `advance_amount_too_large`, `advance_has_refund`,
 * `advance_below_refunds` and `share_has_schedule`.
 */
export async function setMovementShares(
  tx: Executor,
  userId: string,
  movement: LedgerMovement,
  shares: readonly SharesSaid[] | undefined,
  before?: LedgerMovement,
): Promise<void> {
  const recorded = await sharesOn(tx, userId, { movementIds: [movement.id] })
  const owed = shares ?? recorded
  if (owed.length > 0) {
    const checked =
      !before ||
      movement.kind !== before.kind ||
      compare(read(movement.amount), read(before.amount)) < 0 ||
      takesMore(owed, recorded)
    if (checked && movement.kind !== 'expense')
      throw new Refusal(
        'advance_is_expense',
        'Only an expense can be an advance: a transfer or an income cannot be owed back',
      )
    if (shares) {
      await requireDebtors(tx, userId, shares)
      requireShares(shares)
    }
    if (checked) requireWithin(owed, await claimableOf(tx, userId, movement), 'the expense')
  }
  if (shares && shares.length + recorded.length > 0)
    await restate(tx, userId, { movementId: movement.id }, shares)
}

/**
 * States who owes what of a commitment, whole: a part of each occurrence, in the
 * currency it is billed in, or a part of the total of a financing, in euros. Both
 * add up on each installment, where the total takes the part of it that is owed.
 * Left out, nothing is stated, and the shares recorded are held against what the
 * commitment became.
 *
 * Refuses, in this order, with `advance_is_expense`, `claim_needs_financing`,
 * `claim_needs_eur`, then what `setMovementShares` refuses, for the same reasons.
 */
export async function setCommitmentShares(
  tx: Executor,
  userId: string,
  commitment: Commitment,
  shares: readonly (SharesSaid & { perOccurrence: boolean })[] | undefined,
  today: CalendarDate,
): Promise<void> {
  const recorded = await sharesOn(tx, userId, { commitmentIds: [commitment.id] })
  const owed = shares ?? recorded
  if (owed.length > 0) {
    const isFinancing = commitment.kind === 'financing'
    if (commitment.direction !== 'outgoing' || !(isFinancing || commitment.kind === 'subscription'))
      throw new Refusal(
        'advance_is_expense',
        'Only an outgoing subscription or a financing can be partly refunded: its occurrences are expenses',
      )
    const onTotal = owed.filter(({ perOccurrence }) => !perOccurrence)
    if (onTotal.length > 0 && !isFinancing)
      throw new Refusal(
        'claim_needs_financing',
        'Only a financing has a total to owe: a subscription is shared per occurrence',
      )
    if (onTotal.length > 0 && commitment.currency !== 'EUR')
      throw new Refusal(
        'claim_needs_eur',
        'A claim on a financing’s total is in euros: share a financing billed in another currency per installment',
      )
    if (shares) {
      await requireDebtors(tx, userId, shares)
      requireShares(shares)
    }
    if (!shares || takesMore(shares, recorded)) await requireWithinEach(tx, userId, commitment, owed, today)
  }
  if (shares && shares.length + recorded.length > 0)
    await restate(tx, userId, { commitmentId: commitment.id }, shares)
}

/** Holds the shares of a commitment against its total, then against each of its occurrences. */
async function requireWithinEach(
  tx: Executor,
  userId: string,
  commitment: Commitment,
  shares: readonly Said[],
  today: CalendarDate,
): Promise<void> {
  const ofEach = shares.filter(({ perOccurrence }) => perOccurrence)
  if (commitment.kind !== 'financing') {
    requireWithin(ofEach, read(commitment.amount), 'the price of one occurrence')
    return
  }
  const total = read(commitment.totalAmount!)
  const onTotal = shares.filter(({ perOccurrence }) => !perOccurrence)
  requireWithin(onTotal, total, 'the total of the financing')
  if (ofEach.length === 0) return
  const claimed = totalOf(onTotal)
  for (const { position, amount } of await financingSchedule(tx, userId, commitment.id, today))
    requireWithin(ofEach, leftOf(read(amount), claimed, total), `what is left of installment ${position}`)
}

/**
 * Writes on the movement that paid an occurrence the share each person owes of it.
 * A share is stated in the currency of the commitment: it is converted at the rate
 * the movement was, so that it stays the same part of what was paid.
 *
 * Refuses with `commitment_not_found`, and with what `setMovementShares` refuses,
 * when less was paid than what is owed of each occurrence.
 */
export async function createShares(
  tx: Executor,
  userId: string,
  commitmentId: string,
  movement: LedgerMovement,
): Promise<void> {
  // The account it hits is not read here, so any day gives the same answer.
  await commitmentOf(tx, userId, commitmentId, movement.happenedOn)
  const shares = await ofEachOccurrence(tx, userId, commitmentId)
  if (shares.length === 0) return
  const { amount: paid, originalAmount } = movement
  const owed = originalAmount === null ? shares : inEuros(shares, read(paid), read(originalAmount))
  await setMovementShares(
    tx,
    userId,
    movement,
    owed.map(({ debtorActorId, amount }) => ({ debtorActorId, amount })),
  )
}

const CENT = read('0.01')

/**
 * What these shares of an amount billed in another currency come to in the euros it
 * was paid in, each rounded on its own. Within what was billed, they may then still
 * add up to more than what was paid: those cents are taken back, one a share from the
 * last one, and never the only one a share has.
 */
function inEuros(shares: readonly SharesSaid[], paid: Money, billed: Money): SharesSaid[] {
  const converted = shares.map(({ debtorActorId, amount }) => ({
    debtorActorId,
    amount: amountOf(proportion(read(amount), wholeCents(paid), wholeCents(billed))),
  }))
  if (compare(totalOf(shares), billed) > 0) return converted
  let extra = wholeCents(subtract(totalOf(converted), paid))
  for (const share of converted.toReversed()) {
    if (extra <= 0) break
    if (compare(read(share.amount), CENT) <= 0) continue
    share.amount = amountOf(subtract(read(share.amount), CENT))
    extra -= 1
  }
  return converted
}

async function ofEachOccurrence(tx: Executor, userId: string, commitmentId: string): Promise<ShareState[]> {
  const shares = await sharesOn(tx, userId, { commitmentIds: [commitmentId] })
  return shares.filter(({ perOccurrence }) => perOccurrence)
}

/**
 * Holds what others owe of each occurrence against a new price. A share is an amount
 * in the currency of the price, never a percentage: the new price leaves it as it
 * is, and the next occurrences would claim back what was never paid.
 *
 * Refuses with `refund_share_keeps_currency` and `refund_share_above_price`.
 */
export async function checkSharesAfterPrice(
  tx: Executor,
  userId: string,
  before: Commitment,
  after: Commitment,
): Promise<void> {
  const shares = await ofEachOccurrence(tx, userId, before.id)
  if (shares.length === 0) return
  if (after.currency !== before.currency)
    throw new Refusal(
      'refund_share_keeps_currency',
      'The share refunded is stated in the current currency: change or drop it before changing the currency',
    )
  const [owed, price] = [totalOf(shares), read(after.amount)]
  if (compare(price, owed) < 0 && compare(price, read(before.amount)) < 0)
    throw new Refusal(
      'refund_share_above_price',
      `The new price (${amountOf(price)}) is below the share refunded on each occurrence (${amountOf(owed)}): lower that share first`,
    )
}

/** The incomes that pay a share back, by ascending id: the order they are held in. */
async function incomesOf(tx: Executor, userId: string, shareId: string): Promise<string[]> {
  const refunds = await tx<{ movementId: string }[]>`
    select r.movement_id from recoveries.refund r
    join recoveries.advance_share s on s.id = r.share_id
    where s.user_id = ${userId} and s.id = ${shareId}
    order by r.movement_id
  `
  return refunds.map(({ movementId }) => movementId)
}

/**
 * Drops a share by name: nobody owes it any more, or it was stated on the wrong
 * person. What came back on it did come in: those incomes are given back, by
 * ascending id, for their column to be emptied in the same transaction (see
 * index.ts). Its plan goes with it.
 *
 * Refuses with `claim_not_found`, and with `advance_has_refund` when a refund came
 * meanwhile: whoever dropped the share did not know of it.
 */
export async function removeShare(tx: Executor, userId: string, id: string): Promise<string[]> {
  // The incomes before the share, as the correction of one of them takes both.
  const held = await incomesOf(tx, userId, id)
  await holdMovements(tx, userId, held)
  const share = await shareOf(tx, userId, id)
  const incomes = await incomesOf(tx, userId, id)
  // Holding it now, after the share, could wait for a gesture that waits for the share.
  if (incomes.some((income) => !held.includes(income)))
    throw new Refusal('advance_has_refund', 'A refund was linked to this share meanwhile: remove it again')
  await tx`delete from recoveries.refund where share_id = ${share.id}`
  await tx`delete from recoveries.advance_share where id = ${share.id}`
  return incomes
}

/** A share to plan or to write off, held: a rule has nothing to come back itself, its occurrences do. */
async function claimOf(tx: Executor, userId: string, id: string): Promise<ShareState> {
  const share = await shareOf(tx, userId, id)
  if (share.perOccurrence)
    throw new Refusal(
      'claim_is_a_rule',
      'This share is the rule every occurrence copies: name the share of one occurrence, on its movement',
    )
  return share
}

/**
 * Writes off what will never come back on a share: it stops being awaited, and the
 * expense stays whole. Refuses with `claim_not_found` and `claim_is_a_rule`.
 */
export async function closeShare(tx: Executor, userId: string, id: string): Promise<void> {
  const share = await claimOf(tx, userId, id)
  await tx`update recoveries.advance_share set closed = true, updated_at = now() where id = ${share.id}`
}

/** When a share is paid back: that many equal payments, a month apart unless it says otherwise, or line by line. */
export type SchedulePlan =
  | { count: number; firstDueOn: CalendarDate; periodUnit?: PeriodUnit; periodCount?: number }
  | { lines: readonly PlanLine[] }

/**
 * Records when a debtor said they would pay a share back, in place of what they said
 * before; null drops it, and the share is then never late. A plan adds up to its
 * share exactly, so that being late always compares like with like.
 *
 * Refuses with `claim_not_found` and `claim_is_a_rule`; for equal payments with
 * `bad_count`, `bad_amount` when there are more of them than cents to pay,
 * `schedule_too_long`, `bad_period` and `bad_day`; for lines with `schedule_empty`,
 * `bad_amount`, `schedule_sum_mismatch`, `schedule_too_long` and `bad_day`.
 */
export async function setShareSchedule(
  tx: Executor,
  userId: string,
  id: string,
  plan: SchedulePlan | null,
): Promise<PlanLine[]> {
  const share = await claimOf(tx, userId, id)
  const lines =
    plan === null
      ? []
      : 'lines' in plan
        ? statedLines(plan.lines, share.amount)
        : equalLines(plan, share.amount)
  await tx`delete from recoveries.advance_share_installment where share_id = ${share.id}`
  if (lines.length > 0)
    await tx`
      insert into recoveries.advance_share_installment
      ${tx(lines.map((line, index) => ({ shareId: share.id, position: index + 1, ...line })))}
    `
  return lines
}

function statedLines(lines: readonly PlanLine[], owed: string): PlanLine[] {
  if (lines.length === 0)
    throw new Refusal('schedule_empty', 'A plan has at least one line: drop the plan instead')
  for (const { amount } of lines) {
    const due = said(amount)
    if (!due || compare(due, NOTHING) <= 0) throw new Refusal('bad_amount', 'An amount is always positive')
  }
  const planned = totalOf(lines)
  if (compare(planned, read(owed)) !== 0)
    throw new Refusal(
      'schedule_sum_mismatch',
      `The plan adds up to ${amountOf(planned)} but the share is ${owed}`,
    )
  requireLength(lines.length)
  return lines.map(({ dueOn, amount }) => {
    const due = kept(read(amount))
    if (!due) throw new Refusal('bad_amount', 'An amount is at least a cent, once rounded')
    return { dueOn: dayOf(dueOn), amount: due }
  })
}

function equalLines(
  {
    count,
    firstDueOn,
    periodUnit = 'month',
    periodCount = 1,
  }: Extract<SchedulePlan, { firstDueOn: CalendarDate }>,
  owed: string,
): PlanLine[] {
  if (!(Number.isInteger(count) && count > 0))
    throw new Refusal('bad_count', 'A plan has a whole, positive number of payments')
  if (count > wholeCents(read(owed)))
    throw new Refusal('bad_amount', `${owed} does not split into ${count} payments of at least a cent`)
  requireLength(count)
  if (!PERIOD_UNITS.includes(periodUnit))
    throw new Refusal('bad_period', `"${periodUnit}" is not a week, a month or a year`)
  if (!Number.isInteger(periodCount) || periodCount < 1 || periodCount > MAX_PERIODS)
    throw new Refusal(
      'bad_period',
      `${periodCount} is not a whole number of periods, from 1 to ${MAX_PERIODS}`,
    )
  const schedule = {
    totalAmount: owed,
    installmentsTotal: count,
    firstDueOn: dayOf(firstDueOn),
    periodUnit,
    periodCount,
  }
  try {
    return defaultSchedule(schedule)
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    throw new Refusal('bad_day', 'A payment would fall after the year 9999')
  }
}

function requireLength(lines: number): void {
  if (lines > MAX_INSTALLMENTS)
    throw new Refusal('schedule_too_long', `A plan holds ${MAX_INSTALLMENTS} payments at most`)
}

/** The calendar of the kernel has a year 0, that of Postgres does not. */
function dayOf(raw: string): CalendarDate {
  const day = raw.startsWith('0000') ? null : parseCalendarDate(raw)
  if (!day) throw new Refusal('bad_day', `"${raw}" is not a day of the calendar, written YYYY-MM-DD`)
  return day
}

/**
 * Gives the shares an actor owes to another one, when the two turn out to be the
 * same. Refuses with `actor_not_found`, and with `merge_shares_overlap` when both
 * owe on the same thing: adding up two shares, each with its refunds and its plan,
 * is for the person to say.
 */
export async function reassignDebtor(tx: Executor, userId: string, from: string, to: string): Promise<void> {
  const [kept, absorbed] = [await actorOf(tx, userId, to), await actorOf(tx, userId, from)]
  await tx`
    select from recoveries.advance_share where user_id = ${userId} and debtor_actor_id = any(${[from, to]})
    order by id for update
  `
  const [both] = await tx`
    select from recoveries.advance_share a
    join recoveries.advance_share b on b.movement_id = a.movement_id or b.commitment_id = a.commitment_id
    where a.user_id = ${userId} and a.debtor_actor_id = ${from} and b.debtor_actor_id = ${to} and a.id <> b.id
    limit 1
  `
  if (both)
    throw new Refusal(
      'merge_shares_overlap',
      `"${absorbed.name}" and "${kept.name}" both owe a share of the same advance: restate it as one share before merging`,
    )
  await tx`
    update recoveries.advance_share set debtor_actor_id = ${to}
    where user_id = ${userId} and debtor_actor_id = ${from}
  `
}
