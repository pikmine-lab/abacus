import { amountOf, type CalendarDate, compare, type PeriodUnit, sum } from '@abacus/kernel'
import { accountOf, actorOf, categoryOf, type RateLookup, type RateNeed } from '@abacus/ledger'
import { type Executor, Refusal } from '@abacus/platform'
import { defaultSchedule } from './plan.ts'
import { type Commitment, commitmentOf, recordCreated } from './rows.ts'
import {
  billingCurrency,
  CENTS,
  kept,
  requireCardFor,
  requireInvestmentAccount,
  requireNote,
  requirePeriodCount,
  requirePeriodUnit,
  sameAccount,
  toCents,
} from './rules.ts'
import type { Direction, Judgment } from './vocabulary.ts'

/**
 * A commitment is declared with what it says of itself and the day it first
 * falls. What another module attaches to it, whoever declares it writes once it
 * is there: its activity, what a plan buys, who owes a part of it.
 *
 * What a declaration names is checked first, in the order a person fills it in:
 * the actor, the account, the card, the currency. An amount is rounded once, to
 * the cent, and refused with `bad_amount` when nothing is left of it.
 */
export interface SubscriptionInput {
  label: string
  /** Who is paid, or who pays when it is an income. */
  actorId: string
  accountId: string
  /** An expense unless it says otherwise. */
  direction?: Direction
  categoryId?: string
  /** An expense only: the card it is billed to, which debits `accountId`. */
  cardId?: string
  /** What one occurrence costs, in `currency`. */
  amount: string
  /** ISO 4217 code: euros unless it says otherwise. */
  currency?: string
  periodUnit: PeriodUnit
  periodCount?: number
  firstDueOn: CalendarDate
  judgment?: Judgment
  judgmentNote?: string
  /** The day until which it cannot be cancelled. */
  engagedUntil?: CalendarDate
}

export interface FinancingInput {
  label: string
  /** Who is owed. */
  actorId: string
  accountId: string
  categoryId?: string
  cardId?: string
  installmentsTotal: number
  /** What is owed in all. Left out, the lines say it. */
  totalAmount?: string
  /**
   * The schedule as the contract states it, in its order, when it is not equal
   * amounts one period apart: a prorated first month, a day pushed off a weekend.
   */
  installments?: { dueOn: CalendarDate; amount: string }[]
  /** Of the whole schedule, for as long as it lasts. */
  currency?: string
  /** A month unless it says otherwise. */
  periodUnit?: PeriodUnit
  periodCount?: number
  firstDueOn: CalendarDate
}

export interface PlanInput {
  label: string
  /** The account the money leaves. */
  accountId: string
  /** The investment account it feeds. */
  targetAccountId: string
  amount: string
  periodUnit: PeriodUnit
  periodCount?: number
  firstDueOn: CalendarDate
}

/** The rate a commitment in that currency asks for, to read before the transaction that writes it. */
export function currencyNeeds(currency: string | undefined, today: CalendarDate): RateNeed[] {
  const code = (currency ?? 'EUR').toUpperCase()
  return code === 'EUR' ? [] : [{ currency: code, on: today }]
}

/** What a declaration writes: what every commitment has, and what only some have. */
type Row = Pick<
  Commitment,
  | 'kind'
  | 'label'
  | 'actorId'
  | 'accountId'
  | 'amount'
  | 'currency'
  | 'periodUnit'
  | 'periodCount'
  | 'nextDueOn'
> &
  Partial<
    Pick<
      Commitment,
      | 'direction'
      | 'targetAccountId'
      | 'categoryId'
      | 'cardId'
      | 'judgment'
      | 'judgmentNote'
      | 'engagedUntil'
      | 'installmentsTotal'
      | 'totalAmount'
    >
  > & {
    /** Goes with `targetAccountId`: without it, the key that keeps that account an investment one checks nothing. */
    targetAccountBehavior?: 'investment'
  }

type Line = { dueOn: CalendarDate; amount: string }

/** Writes a commitment, the lines of its schedule when it has one, and the first event of its history. */
async function record(
  tx: Executor,
  userId: string,
  row: Row,
  today: CalendarDate,
  schedule: readonly Line[] = [],
): Promise<Commitment> {
  const [{ id }] = await tx<[{ id: string }]>`
    insert into commitments.commitment ${tx({ userId, ...row })} returning id
  `
  if (schedule.length > 0) {
    const lines = schedule.map((line, index) => ({ commitmentId: id, position: index + 1, ...line }))
    await tx`insert into commitments.financing_installment ${tx(lines)}`
  }
  const commitment = await commitmentOf(tx, userId, id, today)
  const { amount, currency } = commitment
  await recordCreated(tx, id, { on: today, amount, currency })
  return commitment
}

/**
 * Declares a payment that comes back until it is cancelled, or an income that
 * does. Refuses with `actor_not_found`, `account_not_found`, what a card or a
 * currency cannot be, `note_too_long`, `category_not_found`, `bad_period` and
 * `bad_amount`. `rates` gives what `currencyNeeds` asked for.
 */
export async function createSubscription(
  tx: Executor,
  userId: string,
  input: SubscriptionInput,
  today: CalendarDate,
  rates: RateLookup,
): Promise<Commitment> {
  const { label, actorId, accountId, direction = 'outgoing', categoryId, cardId } = input
  const { periodUnit, periodCount = 1, firstDueOn, judgment, judgmentNote, engagedUntil } = input
  await actorOf(tx, userId, actorId)
  await accountOf(tx, userId, accountId)
  if (cardId) await requireCardFor(tx, userId, cardId, { kind: 'subscription', direction, accountId })
  const currency = billingCurrency(input.currency, today, rates)
  if (judgmentNote !== undefined) requireNote(judgmentNote)
  if (categoryId) await categoryOf(tx, userId, categoryId)
  requirePeriodUnit(periodUnit)
  requirePeriodCount(periodCount)
  const row: Row = {
    kind: 'subscription',
    direction,
    label,
    actorId,
    accountId,
    categoryId: categoryId ?? null,
    cardId: cardId ?? null,
    amount: kept(toCents(input.amount)),
    currency,
    periodUnit,
    periodCount,
    nextDueOn: firstDueOn,
    judgment: judgment ?? null,
    judgmentNote: judgmentNote ?? null,
    engagedUntil: engagedUntil ?? null,
  }
  return await record(tx, userId, row, today)
}

/**
 * Declares a payment that ends with its schedule: the lines of the contract, or
 * equal ones worked out from the total. Either way they add up to the total, and
 * from then on they are what says how much is owed and when.
 *
 * Refuses what a subscription refuses, `financing_needs_amount` without a total
 * nor a line, `schedule_length_mismatch` and `schedule_sum_mismatch`.
 */
export async function createFinancing(
  tx: Executor,
  userId: string,
  input: FinancingInput,
  today: CalendarDate,
  rates: RateLookup,
): Promise<Commitment> {
  const { label, actorId, accountId, categoryId, cardId, periodUnit = 'month', periodCount = 1 } = input
  await actorOf(tx, userId, actorId)
  await accountOf(tx, userId, accountId)
  if (cardId)
    await requireCardFor(tx, userId, cardId, { kind: 'financing', direction: 'outgoing', accountId })
  const currency = billingCurrency(input.currency, today, rates)
  const { schedule, total } = scheduleOf(input, periodUnit, periodCount)
  if (categoryId) await categoryOf(tx, userId, categoryId)
  requirePeriodUnit(periodUnit)
  requirePeriodCount(periodCount)
  const first = schedule[0]!
  const row: Row = {
    kind: 'financing',
    label,
    actorId,
    accountId,
    categoryId: categoryId ?? null,
    cardId: cardId ?? null,
    amount: first.amount,
    currency,
    periodUnit,
    periodCount,
    nextDueOn: first.dueOn,
    installmentsTotal: schedule.length,
    totalAmount: total,
  }
  return await record(tx, userId, row, today, schedule)
}

/** The lines of a financing, one at least, each to the cent, and what they add up to. */
function scheduleOf(
  input: FinancingInput,
  unit: PeriodUnit,
  count: number,
): { schedule: Line[]; total: string } {
  const { totalAmount, installmentsTotal, installments } = input
  if (totalAmount === undefined && installments === undefined)
    throw new Refusal('financing_needs_amount', 'A financing needs a total amount or a schedule')
  const lines = installments ?? equalLines(input, totalAmount ?? '', unit, count)
  if (lines.length !== installmentsTotal)
    throw new Refusal(
      'schedule_length_mismatch',
      `The schedule has ${lines.length} installments but the plan says ${installmentsTotal}`,
    )
  const cents = lines.map(({ amount }) => toCents(amount))
  const scheduled = sum(cents, CENTS)
  const total = totalAmount === undefined ? scheduled : toCents(totalAmount)
  if (compare(scheduled, total) !== 0)
    throw new Refusal(
      'schedule_sum_mismatch',
      `The installments add up to ${amountOf(scheduled)} but the total is ${amountOf(total)}`,
    )
  return {
    // First: no line at all adds up to nothing, which is refused.
    total: kept(total),
    schedule: cents.map((amount, index) => ({ dueOn: lines[index]!.dueOn, amount: kept(amount) })),
  }
}

/** Equal lines, one period apart. None for a number of them that is no number of lines: its length is then wrong. */
function equalLines(
  { installmentsTotal, firstDueOn }: FinancingInput,
  totalAmount: string,
  periodUnit: PeriodUnit,
  periodCount: number,
): Line[] {
  if (!Number.isInteger(installmentsTotal) || installmentsTotal < 1) return []
  requirePeriodUnit(periodUnit)
  requirePeriodCount(periodCount)
  const total = amountOf(toCents(totalAmount))
  return defaultSchedule({ totalAmount: total, installmentsTotal, firstDueOn, periodUnit, periodCount })
}

/**
 * Declares euros that leave an account for an investment one, period after
 * period. It pays nobody, so it has no actor and no category: an occurrence is a
 * transfer between two accounts of the person, and the purchase it funds.
 *
 * Refuses with `account_not_found`, `not_an_investment_account`,
 * `account_closed`, `same_account`, `bad_period` and `bad_amount`.
 */
export async function createPlan(
  tx: Executor,
  userId: string,
  input: PlanInput,
  today: CalendarDate,
): Promise<Commitment> {
  const { label, accountId, targetAccountId, periodUnit, periodCount = 1, firstDueOn } = input
  await accountOf(tx, userId, accountId)
  await requireInvestmentAccount(tx, userId, targetAccountId)
  if (accountId === targetAccountId) throw sameAccount()
  requirePeriodUnit(periodUnit)
  requirePeriodCount(periodCount)
  const row: Row = {
    kind: 'investment_plan',
    label,
    actorId: null,
    accountId,
    targetAccountId,
    targetAccountBehavior: 'investment',
    amount: kept(toCents(input.amount)),
    currency: 'EUR',
    periodUnit,
    periodCount,
    nextDueOn: firstDueOn,
  }
  return await record(tx, userId, row, today)
}
