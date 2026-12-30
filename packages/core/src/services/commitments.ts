import { recordPayment } from '@abacus/commitments'
import type { HistoryFetcher, Rate } from '@abacus/market'
import { db, type Executor } from '../db/client.ts'
import { getAccount } from '../db/datasources/accounts.ts'
import { getActor } from '../db/datasources/actors.ts'
import { sharesOfCommitments } from '../db/datasources/advances.ts'
import { getCard } from '../db/datasources/cards.ts'
import {
  type AccountPeriod,
  accountTimeline,
  coveragesOf,
  getCommitment,
  getCommitmentForUpdate,
  insertCommitment,
  insertCommitmentEvent,
  listCommitmentEvents,
  listCommitments as listCommitmentsDs,
  reservesOf,
  updateCommitment,
} from '../db/datasources/commitments.ts'
import {
  deleteInstallments,
  dueInstallments,
  insertInstallments,
  listInstallments,
  listInstallmentsForUpdate,
  type NewInstallment,
  nextPendingInstallment,
  resyncFinancing,
  scheduleProgress,
  settleInstallment,
  shiftPositions,
  updateInstallmentPlan,
} from '../db/datasources/installments.ts'
import { getAsset } from '../db/datasources/investments.ts'
import type { ShareInput } from '../domain/advance.ts'
import { DomainError, throughModule } from '../domain/errors.ts'
import { boundedNote } from '../domain/note.ts'
import { addPeriod, endOfMonth } from '../domain/period.ts'
import { type SortChoice, type SortFields, sortBy } from '../domain/sort.ts'
import type {
  Commitment,
  CommitmentEvent,
  CommitmentReserve,
  FinancingCoverage,
  InvestmentOperation,
  Judgment,
  Movement,
  PeriodUnit,
  ShareState,
} from '../domain/types.ts'
import {
  type CommitmentShareInput,
  occurrenceShares,
  setCommitmentSharesIn,
  setMovementSharesIn,
} from './advances.ts'
import { currentDayOf } from './day.ts'
import { eurRateLatest, type RateNeed, type Rates, toEur, writeAtRates } from './fx.ts'
import { recordOperationIn } from './investments.ts'
import { correctMovementIn, declareMovementIn, deleteMovementIn, rateNeedsOf } from './movements.ts'

/**
 * The currency a commitment bills in, resolved at declaration. A foreign one
 * is asked for its rate right away: that validates the code and backfills the
 * pair, so the forecasts (committed monthly cost) can convert without waiting
 * for a first occurrence.
 */
function resolveCurrency(currency: string | undefined, today: string, rates: Rates): string {
  const code = (currency ?? 'EUR').toUpperCase()
  if (code !== 'EUR') rates(code, today)
  return code
}

/** The rate resolveCurrency asks for, to read before the transaction opens. */
function currencyNeeds(currency: string | undefined, today: string): RateNeed[] {
  const code = (currency ?? 'EUR').toUpperCase()
  return code === 'EUR' ? [] : [{ currency: code, on: today }]
}

async function requireActor(tx: Executor, userId: string, actorId: string): Promise<void> {
  if (!(await getActor(tx, userId, actorId)))
    throw new DomainError('actor_not_found', `No actor ${actorId} for this user`)
}

async function requireAccount(tx: Executor, userId: string, accountId: string): Promise<void> {
  if (!(await getAccount(tx, userId, accountId)))
    throw new DomainError('account_not_found', `No account ${accountId} for this user`)
}

async function requireRefs(tx: Executor, userId: string, actorId: string, accountId: string): Promise<void> {
  await requireActor(tx, userId, actorId)
  await requireAccount(tx, userId, accountId)
}

/**
 * The account a plan feeds. Only an investment account carries the purchase its
 * occurrences write, and a closed one carries nothing at all: refusing here
 * says which account is wrong, where the database would only say a plan is.
 */
async function requireInvestmentAccount(tx: Executor, userId: string, accountId: string): Promise<void> {
  const account = await getAccount(tx, userId, accountId)
  if (!account) throw new DomainError('account_not_found', `No account ${accountId} for this user`)
  if (account.behavior !== 'investment')
    throw new DomainError(
      'not_an_investment_account',
      `"${account.name}" is not an investment account: a scheduled placement can only feed one`,
    )
  if (account.closedOn)
    throw new DomainError('account_closed', `"${account.name}" is closed: reopen it before writing to it`)
}

/**
 * The card a commitment is billed to. Only an expense has one, an outgoing
 * subscription or a financing: a revenue is not paid with a card, and a
 * placement is a transfer between two accounts. A financing keeps its written
 * schedule, which says what is owed and when; the card says what pays each
 * installment and when the account is debited. The card debits the account
 * the commitment hits today; after a later move, an occurrence that lands on
 * another account is paid without it (see confirmNextOccurrence).
 */
async function requireCardFor(
  tx: Executor,
  userId: string,
  cardId: string,
  commitment: { kind: Commitment['kind']; direction: Commitment['direction']; accountId: string },
): Promise<void> {
  if (commitment.kind === 'investment_plan' || commitment.direction !== 'outgoing')
    throw new DomainError(
      'card_needs_expense',
      'Only an outgoing subscription or a financing is billed to a card',
    )
  const card = await getCard(tx, userId, cardId)
  if (!card) throw new DomainError('card_not_found', `No card ${cardId} for this user`)
  if (card.accountId !== commitment.accountId)
    throw new DomainError(
      'card_other_account',
      `Card "${card.name}" debits another account than this commitment's`,
    )
}

async function requireAsset(tx: Executor, userId: string, assetId: string): Promise<void> {
  if (!(await getAsset(tx, userId, assetId)))
    throw new DomainError('asset_not_found', `No asset ${assetId} for this user`)
}

/**
 * The account in force on a date. The timeline starts with the account the
 * commitment was declared on, so there is always one to fall back to.
 */
function accountAt(timeline: AccountPeriod[], on: string): string {
  let accountId = timeline[0]!.accountId
  for (const period of timeline) if (period.since !== null && period.since <= on) accountId = period.accountId
  return accountId
}

export interface SubscriptionInput {
  label: string
  actorId: string
  accountId: string
  direction?: 'outgoing' | 'incoming' | undefined
  categoryId?: string | undefined
  activityId?: string | undefined
  amount: number
  /** ISO 4217 code the commitment bills in; each occurrence converts like any movement. */
  currency?: string | undefined
  periodUnit: PeriodUnit
  periodCount?: number | undefined
  firstDueOn: string
  judgment?: Judgment | undefined
  judgmentNote?: string | undefined
  engagedUntil?: string | undefined
  /** Outgoing only: the card it is billed to, which must debit `accountId`. */
  cardId?: string | undefined
  /**
   * Outgoing only: who pays part of each occurrence back, and how much of it,
   * in the billing currency. Every confirmed occurrence is an advance on
   * these shares (see advances.ts).
   */
  refundShares?: ShareInput[] | undefined
}

export async function createSubscription(
  userId: string,
  input: SubscriptionInput,
  history?: HistoryFetcher,
): Promise<Commitment> {
  const today = await currentDayOf(userId)
  const needs = () => currencyNeeds(input.currency, today)
  return await writeAtRates(needs, history, async (tx, rates) => {
    await requireRefs(tx, userId, input.actorId, input.accountId)
    if (input.cardId)
      await requireCardFor(tx, userId, input.cardId, {
        kind: 'subscription',
        direction: input.direction ?? 'outgoing',
        accountId: input.accountId,
      })
    const currency = resolveCurrency(input.currency, today, rates)
    const commitment = await insertCommitment(tx, {
      userId,
      kind: 'subscription',
      direction: input.direction ?? 'outgoing',
      cardId: input.cardId ?? null,
      label: input.label,
      actorId: input.actorId,
      accountId: input.accountId,
      categoryId: input.categoryId ?? null,
      activityId: input.activityId ?? null,
      amount: input.amount,
      currency,
      periodUnit: input.periodUnit,
      periodCount: input.periodCount ?? 1,
      nextDueOn: input.firstDueOn,
      judgment: input.judgment ?? null,
      judgmentNote: boundedNote(input.judgmentNote) ?? null,
      engagedUntil: input.engagedUntil ?? null,
    })
    if (input.refundShares)
      await setCommitmentSharesIn(
        tx,
        userId,
        commitment,
        input.refundShares.map((share) => ({ ...share, perOccurrence: true })),
      )
    await insertCommitmentEvent(tx, commitment.id, today, 'created', input.amount, null, null, currency)
    return commitment
  })
}

/** One line of a payment plan, exactly as the contract states it. */
export interface InstallmentInput {
  dueOn: string
  amount: number
}

export interface FinancingInput {
  label: string
  actorId: string
  accountId: string
  categoryId?: string | undefined
  activityId?: string | undefined
  installmentsTotal: number
  /**
   * What is owed in total. The default schedule is built from it: equal
   * amounts, the rounding cent landing on the last one, one period apart.
   */
  totalAmount?: number | undefined
  /**
   * The plan spelled out, when it is not N equal amounts on the same day: a
   * prorated first month, a date pushed off a weekend, uneven thirds. It
   * replaces the generated schedule and its sum must match the total.
   */
  installments?: InstallmentInput[] | undefined
  /** ISO 4217 code the whole plan is written in: total, installments, nominal. */
  currency?: string | undefined
  periodUnit?: PeriodUnit | undefined
  periodCount?: number | undefined
  firstDueOn: string
  /** The card its installments are charged to, which must debit `accountId`. */
  cardId?: string | undefined
  /**
   * Who pays part of it back: per instalment (each confirmed one is an
   * advance on its share), or on the total, paid back on a rhythm of their
   * own. One way for everyone (see advances.ts).
   */
  refundShares?: CommitmentShareInput[] | undefined
}

/**
 * The default plan: equal installments one period apart, the rounding
 * difference carried by the last one so the schedule always sums to the total
 * exactly (1 000 € in 3 is 333,33 + 333,33 + 333,34, never 999,99).
 */
export function defaultSchedule(input: {
  totalAmount: number
  installmentsTotal: number
  firstDueOn: string
  periodUnit?: PeriodUnit | undefined
  periodCount?: number | undefined
}): InstallmentInput[] {
  const unit = input.periodUnit ?? 'month'
  const count = input.periodCount ?? 1
  const cents = Math.round(input.totalAmount * 100)
  const share = Math.floor(cents / input.installmentsTotal)
  let dueOn = input.firstDueOn
  const schedule: InstallmentInput[] = []
  for (let position = 1; position <= input.installmentsTotal; position++) {
    const isLast = position === input.installmentsTotal
    const amount = isLast ? cents - share * (input.installmentsTotal - 1) : share
    schedule.push({ dueOn, amount: amount / 100 })
    dueOn = addPeriod(dueOn, unit, count)
  }
  return schedule
}

/**
 * A payment plan is stated as a total over N installments, so that is what is
 * asked, and the schedule it implies is written down: equal amounts one period
 * apart. A caller who knows better passes the plan line by line instead:
 * an uneven split, a prorated first month, a date pushed off a weekend.
 *
 * Either way the schedule must add up to the total, and it becomes the source
 * of truth: the remaining due is the sum of what is still owed, never a
 * subtraction that rounding could bend.
 */
export async function createFinancing(
  userId: string,
  input: FinancingInput,
  history?: HistoryFetcher,
): Promise<Commitment> {
  const today = await currentDayOf(userId)
  const needs = () => currencyNeeds(input.currency, today)
  return await writeAtRates(needs, history, async (tx, rates) => {
    await requireRefs(tx, userId, input.actorId, input.accountId)
    if (input.cardId)
      await requireCardFor(tx, userId, input.cardId, {
        kind: 'financing',
        direction: 'outgoing',
        accountId: input.accountId,
      })
    const currency = resolveCurrency(input.currency, today, rates)
    if (input.totalAmount === undefined && input.installments === undefined)
      throw new DomainError('financing_needs_amount', 'A financing needs a total amount or a schedule')

    const schedule =
      input.installments ??
      defaultSchedule({
        totalAmount: input.totalAmount!,
        installmentsTotal: input.installmentsTotal,
        firstDueOn: input.firstDueOn,
        periodUnit: input.periodUnit,
        periodCount: input.periodCount,
      })

    if (schedule.length !== input.installmentsTotal)
      throw new DomainError(
        'schedule_length_mismatch',
        `The schedule has ${schedule.length} installments but the plan says ${input.installmentsTotal}`,
      )

    const scheduled = schedule.reduce((sum, line) => sum + Math.round(line.amount * 100), 0)
    const total = input.totalAmount !== undefined ? Math.round(input.totalAmount * 100) : scheduled
    if (scheduled !== total)
      throw new DomainError(
        'schedule_sum_mismatch',
        `The installments add up to ${scheduled / 100} but the total is ${total / 100}`,
      )

    // The stored amount is the plan's nominal installment, used for "roughly x
    // per month"; each occurrence carries its own real amount.
    const installmentAmount = schedule[0]!.amount
    const commitment = await insertCommitment(tx, {
      userId,
      kind: 'financing',
      direction: 'outgoing',
      cardId: input.cardId ?? null,
      label: input.label,
      actorId: input.actorId,
      accountId: input.accountId,
      categoryId: input.categoryId ?? null,
      activityId: input.activityId ?? null,
      amount: installmentAmount,
      currency,
      periodUnit: input.periodUnit ?? 'month',
      periodCount: input.periodCount ?? 1,
      nextDueOn: schedule[0]!.dueOn,
      installmentsTotal: input.installmentsTotal,
      totalAmount: total / 100,
    })
    await insertInstallments(
      tx,
      commitment.id,
      schedule.map((line, index) => ({ position: index + 1, dueOn: line.dueOn, amount: line.amount })),
    )
    if (input.refundShares) await setCommitmentSharesIn(tx, userId, commitment, input.refundShares)
    await insertCommitmentEvent(tx, commitment.id, today, 'created', installmentAmount, null, null, currency)
    return commitment
  })
}

export interface InvestmentPlanInput {
  label: string
  /** The account the money leaves: any account the user owns, bank or broker cash. */
  accountId: string
  /** The investment account it feeds, where the purchase lands. */
  targetAccountId: string
  /** What each occurrence buys there. */
  assetId: string
  amount: number
  periodUnit: PeriodUnit
  periodCount?: number
  firstDueOn: string
  activityId?: string
}

/**
 * Declares a scheduled placement: a fixed sum leaving one account for an
 * investment account at a regular interval, and buying an asset there.
 *
 * It bills nobody, so it carries no actor and no category: what an occurrence
 * produces is an internal transfer, neutral by construction, plus the purchase
 * that transfer funded. The two accounts are both the user's, and they cannot
 * be the same one.
 *
 * Euros only, unlike the other kinds. An occurrence writes an operation, and
 * operations are not multi-currency yet: accepting a foreign plan would price
 * the purchase in euros behind the user's back, which is exactly the kind of
 * invented number the average cost must never carry.
 */
export async function createInvestmentPlan(userId: string, input: InvestmentPlanInput): Promise<Commitment> {
  const sql = db()
  return await sql.begin(async (tx) => {
    const today = await currentDayOf(userId, tx)
    await requireAccount(tx, userId, input.accountId)
    await requireInvestmentAccount(tx, userId, input.targetAccountId)
    await requireAsset(tx, userId, input.assetId)
    if (input.accountId === input.targetAccountId)
      throw new DomainError(
        'same_account',
        'A placement moves money from one account to another: those two are the same',
      )
    const commitment = await insertCommitment(tx, {
      userId,
      kind: 'investment_plan',
      direction: 'outgoing',
      label: input.label,
      actorId: null,
      accountId: input.accountId,
      targetAccountId: input.targetAccountId,
      targetAccountBehavior: 'investment',
      assetId: input.assetId,
      activityId: input.activityId ?? null,
      amount: input.amount,
      currency: 'EUR',
      periodUnit: input.periodUnit,
      periodCount: input.periodCount ?? 1,
      nextDueOn: input.firstDueOn,
    })
    await insertCommitmentEvent(tx, commitment.id, today, 'created', input.amount, null, null, 'EUR')
    return commitment
  })
}

/**
 * A commitment with its amount re-said in euros at the latest known rate.
 * `amount` stays in the billing currency (it is what the provider states);
 * `amountEur` is what forecast sums add up, equal to it on a EUR commitment
 * and null in the one case no rate was ever fetched for the pair.
 * `refundEur` is what is paid back of each occurrence, its shares per
 * occurrence added up and re-said the same way, null when nobody pays any.
 * `shares` are who owes what of it, per occurrence or on a financing's total.
 */
export type CommitmentWithEur = Commitment & {
  amountEur: string | null
  refundEur: string | null
  shares: ShareState[]
}

/** The latest known rate of every foreign currency these commitments bill in. */
async function latestRates(
  tx: Executor,
  commitments: Commitment[],
  history: HistoryFetcher | undefined,
): Promise<Map<string, Rate | null>> {
  const codes = [...new Set(commitments.map((c) => c.currency).filter((c) => c !== 'EUR'))]
  const rates = new Map<string, Rate | null>()
  for (const code of codes) rates.set(code, await eurRateLatest(tx, code, history))
  return rates
}

/** A stated amount re-said in euros at the latest rate; null when none is known. */
function eurOf(amount: string, currency: string, rates: Map<string, Rate | null>): string | null {
  if (currency === 'EUR') return amount
  const rate = rates.get(currency)
  return rate ? toEur(Number(amount), rate).toFixed(2) : null
}

async function withEurAmounts<T extends Commitment>(
  tx: Executor,
  commitments: T[],
  history: HistoryFetcher | undefined,
): Promise<(T & { amountEur: string | null; refundEur: string | null; shares: ShareState[] })[]> {
  const rates = await latestRates(tx, commitments, history)
  const shares = await sharesOfCommitments(
    tx,
    commitments.map((c) => c.id),
  )
  return commitments.map((c) => ({ ...c, ...eurAmounts(c, rates, shares) }))
}

function eurAmounts(c: Commitment, rates: Map<string, Rate | null>, shares: ShareState[]) {
  const own = shares.filter((s) => s.commitmentId === c.id)
  const perOccurrence = own.filter((s) => s.perOccurrence)
  const refund = perOccurrence.reduce((sum, s) => sum + Math.round(Number(s.amount) * 100), 0) / 100
  return {
    amountEur: eurOf(c.amount, c.currency, rates),
    refundEur: perOccurrence.length === 0 ? null : eurOf(refund.toFixed(2), c.currency, rates),
    shares: own,
  }
}

export async function listCommitments(
  userId: string,
  activeOnly = true,
  history?: HistoryFetcher,
): Promise<CommitmentWithEur[]> {
  const sql = db()
  const on = await currentDayOf(userId, sql)
  return await withEurAmounts(sql, await listCommitmentsDs(sql, userId, { on, activeOnly }), history)
}

export interface FinancingProgress {
  paidInstallments: number
  paidTotal: string
  /** Sum of the installments still owed, in the plan's own currency. */
  remainingDue: number
  /** The same in euros at the latest rate: what a sum across plans adds up. */
  remainingDueEur: number | null
  /** Amount of the next installment, which may differ from the others. */
  nextAmount: number | null
  /**
   * What money received covers of the installments, as every net deducts it:
   * claims on its total and its reserve together, and the claims alone.
   * Null when nobody owes anything of its total and nobody gave money for it.
   */
  coverage: (MoneyCoverage & { refunds: MoneyCoverage | null }) | null
}

/** Of the installments, what money received covers of those paid, and what waits for those to come. */
export interface MoneyCoverage {
  covered: number
  ahead: number
}

/**
 * Commitments plus, for financings, the derived progress (paid, remaining
 * due), and for those an income was received for, their reserve.
 */
export async function listCommitmentsWithProgress(
  userId: string,
  activeOnly = true,
  history?: HistoryFetcher,
): Promise<
  (CommitmentWithEur & { progress: FinancingProgress | null; reserve: CommitmentReserve | null })[]
> {
  const sql = db()
  const on = await currentDayOf(userId, sql)
  const raw = await listCommitmentsDs(sql, userId, { on, activeOnly })
  const rates = await latestRates(sql, raw, history)
  const ids = raw.map((c) => c.id)
  const [shares, reserveRows, coverageRows] = await Promise.all([
    sharesOfCommitments(sql, ids),
    reservesOf(sql, ids),
    coveragesOf(sql, ids),
  ])
  const reserves = new Map(reserveRows.map((r) => [r.commitmentId, r]))
  const coverages = new Map(coverageRows.map((r) => [r.commitmentId, r]))
  return await Promise.all(
    raw.map(async (c) => {
      const eur = { ...eurAmounts(c, rates, shares), reserve: reserves.get(c.id) ?? null }
      if (c.kind !== 'financing') return { ...c, ...eur, progress: null }
      const progress = await scheduleProgress(sql, c.id)
      if (!progress) return { ...c, ...eur, progress: null }
      const remainingDueEur = eurOf(progress.remainingDue, c.currency, rates)
      return {
        ...c,
        ...eur,
        progress: {
          paidInstallments: progress.paid,
          paidTotal: progress.paidAmount,
          remainingDue: Number(progress.remainingDue),
          remainingDueEur: remainingDueEur === null ? null : Number(remainingDueEur),
          nextAmount: progress.nextAmount === null ? null : Number(progress.nextAmount),
          coverage: moneyCoverage(coverages.get(c.id)),
        },
      }
    }),
  )
}

function moneyCoverage(row: FinancingCoverage | undefined): FinancingProgress['coverage'] {
  if (!row) return null
  return {
    covered: Number(row.covered),
    ahead: Number(row.ahead),
    refunds:
      row.refundsCovered === null
        ? null
        : { covered: Number(row.refundsCovered), ahead: Number(row.refundsAhead) },
  }
}

export async function commitmentEvents(userId: string, id: string): Promise<CommitmentEvent[]> {
  const sql = db()
  const commitment = await getCommitment(sql, userId, id, await currentDayOf(userId, sql))
  if (!commitment) throw new DomainError('commitment_not_found', `No commitment ${id} for this user`)
  return await listCommitmentEvents(sql, id)
}

export async function changeAmount(
  userId: string,
  id: string,
  newAmount: number,
  effectiveOn?: string,
  opts: { currency?: string; history?: HistoryFetcher } = {},
): Promise<Commitment> {
  const today = await currentDayOf(userId)
  // Read only when the currency changes: a plain price change must not depend
  // on the network.
  const needs = async (sql: Executor) => {
    if (opts.currency === undefined) return []
    const billed = await getCommitment(sql, userId, id, today)
    return !billed || opts.currency.toUpperCase() === billed.currency
      ? []
      : currencyNeeds(opts.currency, today)
  }
  return await writeAtRates(needs, opts.history, async (tx, rates) => {
    const commitment = await getCommitmentForUpdate(tx, userId, id, today)
    if (!commitment) throw new DomainError('commitment_not_found', `No commitment ${id} for this user`)
    // The billing currency moves with the price and nothing else: it is what
    // the new amount is stated in, and past events keep the currency of their
    // own day. A financing's plan is written in its currency, so it stays.
    // Unchanged, it is already validated and backfilled.
    const requested = (opts.currency ?? commitment.currency).toUpperCase()
    const currency = requested === commitment.currency ? requested : resolveCurrency(requested, today, rates)
    if (currency !== commitment.currency && commitment.kind === 'financing')
      throw new DomainError(
        'financing_keeps_currency',
        'A financing schedule is written in its currency: it does not change mid-plan',
      )
    // The share owed back is stated in the billing currency and in euros of
    // it, never as a percentage: a new price leaves it as it is, so a price
    // that falls below it, or a currency that changes under it, would leave
    // every next occurrence claiming what was never paid.
    const rules = (await sharesOfCommitments(tx, [commitment.id])).filter((s) => s.perOccurrence)
    const share =
      rules.length === 0 ? null : rules.reduce((sum, s) => sum + Math.round(Number(s.amount) * 100), 0) / 100
    if (share !== null && currency !== commitment.currency)
      throw new DomainError(
        'refund_share_keeps_currency',
        'The share refunded is stated in the current currency: change or drop it before changing the currency',
      )
    if (share !== null && newAmount < share)
      throw new DomainError(
        'refund_share_above_price',
        `The new price (${newAmount}) is below the share refunded on each occurrence (${share}): lower that share first`,
      )
    const updated = await updateCommitment(tx, userId, id, today, { amount: newAmount, currency })
    await insertCommitmentEvent(
      tx,
      id,
      effectiveOn ?? today,
      'price_changed',
      newAmount,
      null,
      null,
      currency,
    )
    return updated!
  })
}

/**
 * Moves what a commitment hits to another account, from a date.
 *
 * A recurring payment that changes account is an event, not a typo, and the
 * date is the whole point. It is usually known before it takes effect ("from
 * next month it leaves the other account"), so it is declared the day it is
 * learnt instead of having to be remembered on the right day. And an occurrence
 * confirmed late lands on the account the money really left, not on the one in
 * force the day someone got round to confirming it.
 *
 * Movements already declared are untouched, here as everywhere: they state what
 * happened, on the account it happened on.
 */
export async function moveAccount(
  userId: string,
  id: string,
  accountId: string,
  effectiveOn?: string,
): Promise<Commitment> {
  const sql = db()
  return await sql.begin(async (tx) => {
    const today = await currentDayOf(userId, tx)
    const commitment = await getCommitmentForUpdate(tx, userId, id, today)
    if (!commitment) throw new DomainError('commitment_not_found', `No commitment ${id} for this user`)
    await requireAccount(tx, userId, accountId)
    if (accountId === commitment.targetAccountId)
      throw new DomainError(
        'same_account',
        'A placement moves money from one account to another: this is the account it feeds',
      )
    await insertCommitmentEvent(tx, id, effectiveOn ?? today, 'account_changed', null, null, accountId)
    return (await getCommitment(tx, userId, id, today))!
  })
}

/**
 * What a commitment says about itself, once it exists. Everything a person can
 * mistype when declaring it is here: its label, who bills it, how it is filed,
 * how often it falls.
 *
 * Three things stay out on purpose. The amount, because a price change is dated
 * history (changeAmount) and a financing's nominal amount derives from its
 * schedule. The account, for the same reason: a payment that moves accounts
 * does so on a date (moveAccount). And the direction, because an expense turned
 * income is not the same commitment corrected, it is another one: its own past
 * movements would contradict it.
 */
export interface CommitmentEdit {
  label?: string
  actorId?: string
  categoryId?: string | null
  activityId?: string | null
  periodUnit?: PeriodUnit
  periodCount?: number
  engagedUntil?: string | null
  /**
   * Investment plan only: the investment account it feeds, and what it buys
   * there. Both are corrections and not history, unlike the source account: the
   * occurrences already confirmed keep the account they landed on and the asset
   * they bought, which is what happened.
   */
  targetAccountId?: string
  assetId?: string
  /**
   * Outgoing subscription or financing only: the card it is billed to, null
   * for a direct debit. A correction like the others: the occurrences already
   * confirmed keep what paid them.
   */
  cardId?: string | null
  /**
   * Who pays part of it back, restated whole (see advances.ts): per
   * occurrence on a subscription, per instalment or on the total on a
   * financing. Null or an empty list drops every share. The occurrences
   * already confirmed keep the shares they were written with.
   */
  refundShares?: CommitmentShareInput[] | null
}

const EDITABLE = [
  'label',
  'actorId',
  'categoryId',
  'activityId',
  'periodUnit',
  'periodCount',
  'engagedUntil',
  'targetAccountId',
  'assetId',
  'cardId',
] as const

/**
 * Corrects an existing commitment. The movements it already produced are left
 * alone: they state what happened, on the account it happened on, and rewriting
 * them would move balances that were checked against a real bank. The
 * correction takes effect from the next occurrence.
 */
export async function editCommitment(userId: string, id: string, input: CommitmentEdit): Promise<Commitment> {
  const sql = db()
  return await sql.begin(async (tx) => {
    const today = await currentDayOf(userId, tx)
    const commitment = await getCommitmentForUpdate(tx, userId, id, today)
    if (!commitment) throw new DomainError('commitment_not_found', `No commitment ${id} for this user`)
    if (input.actorId !== undefined) await requireActor(tx, userId, input.actorId)
    if (commitment.kind === 'financing' && input.engagedUntil)
      throw new DomainError(
        'financing_has_no_lock_in',
        'A financing ends at its last installment: it carries no lock-in date',
      )
    const plan = commitment.kind === 'investment_plan'
    if (plan && (input.actorId !== undefined || input.categoryId || input.engagedUntil))
      throw new DomainError(
        'placement_has_no_actor',
        'A scheduled placement pays nobody: it carries no actor, no category and no lock-in date',
      )
    if (!plan && (input.targetAccountId !== undefined || input.assetId !== undefined))
      throw new DomainError(
        'not_a_placement',
        'Only a scheduled placement feeds an investment account and buys an asset',
      )
    if (input.targetAccountId !== undefined) {
      await requireInvestmentAccount(tx, userId, input.targetAccountId)
      // Read on the commitment rather than on the timeline: the source it moved
      // to is the account the next occurrences will leave.
      if (input.targetAccountId === commitment.accountId)
        throw new DomainError(
          'same_account',
          'A placement moves money from one account to another: those two are the same',
        )
    }
    if (input.assetId !== undefined) await requireAsset(tx, userId, input.assetId)
    if (input.cardId) await requireCardFor(tx, userId, input.cardId, commitment)
    if (input.refundShares !== undefined)
      await setCommitmentSharesIn(tx, userId, commitment, input.refundShares ?? [])

    const patch: Record<string, unknown> = {}
    for (const key of EDITABLE) if (input[key] !== undefined) patch[key] = input[key]
    if (Object.keys(patch).length === 0) return (await getCommitment(tx, userId, id, today))!
    return (await updateCommitment(tx, userId, id, today, patch))!
  })
}

export async function setJudgment(
  userId: string,
  id: string,
  judgment: Judgment,
  note?: string,
): Promise<Commitment> {
  const sql = db()
  return await sql.begin(async (tx) => {
    const today = await currentDayOf(userId, tx)
    const commitment = await getCommitmentForUpdate(tx, userId, id, today)
    if (!commitment) throw new DomainError('commitment_not_found', `No commitment ${id} for this user`)
    if (commitment.kind !== 'subscription')
      throw new DomainError('not_a_subscription', 'Only subscriptions carry a judgment')
    // A judgment posed without a note keeps the note it had: the web row's
    // selector sends none, and its gesture must not erase what was written.
    // An emptied note is none, whichever interface emptied it.
    const updated = await updateCommitment(tx, userId, id, today, {
      judgment,
      ...(note !== undefined && { judgmentNote: boundedNote(note.trim()) || null }),
    })
    await insertCommitmentEvent(
      tx,
      id,
      today,
      'judgment_changed',
      null,
      `${judgment}${note ? `: ${note}` : ''}`,
    )
    return updated!
  })
}

export async function cancelCommitment(userId: string, id: string, on?: string): Promise<Commitment> {
  const sql = db()
  return await sql.begin(async (tx) => {
    const today = await currentDayOf(userId, tx)
    const commitment = await getCommitmentForUpdate(tx, userId, id, today)
    if (!commitment) throw new DomainError('commitment_not_found', `No commitment ${id} for this user`)
    if (commitment.cancelledOn)
      throw new DomainError('already_cancelled', 'This commitment is already cancelled')
    // Paid off, a financing is already over: closing it would date its end
    // on the day of the gesture instead of the day it was really paid.
    if (commitment.settledOn)
      throw new DomainError(
        'financing_settled',
        `This financing was paid off on ${commitment.settledOn}: it is already closed`,
      )
    const cancelledOn = on ?? today
    const updated = await updateCommitment(tx, userId, id, today, { cancelledOn })
    await insertCommitmentEvent(tx, id, cancelledOn, 'cancelled')
    return updated!
  })
}

/** What one period of a commitment costs per month, in its own currency. */
export function monthlyEquivalent(c: Pick<Commitment, 'amount' | 'periodUnit' | 'periodCount'>): number {
  const amount = Number(c.amount)
  const perMonth =
    c.periodUnit === 'month'
      ? 1 / c.periodCount
      : c.periodUnit === 'year'
        ? 1 / (12 * c.periodCount)
        : 52 / (12 * c.periodCount)
  return Math.round(amount * perMonth * 100) / 100
}

/**
 * What a commitment costs a month in euros at the latest rate: what every sum
 * across commitments must use (a USD line added as-is would count dollars as
 * euros). It is the gross, what leaves the account: a share someone pays back
 * on each occurrence is still to come, and a net only deducts money that has
 * moved (AGENTS.md). That share is `monthlyExpectedRefundEur`, said beside the
 * cost, never taken off it; once it lands, the analysis reads the expense net.
 *
 * A commitment whose pair was never priced contributes nothing rather than a
 * guess; the row itself still shows its own currency.
 */
export function monthlyEquivalentEur(
  c: Pick<CommitmentWithEur, 'amountEur' | 'periodUnit' | 'periodCount'>,
): number {
  if (c.amountEur === null) return 0
  return monthlyEquivalent({ amount: c.amountEur, periodUnit: c.periodUnit, periodCount: c.periodCount })
}

/** What someone is expected to pay back a month on a subscription, in euros; 0 when nobody does. */
export function monthlyExpectedRefundEur(
  c: Pick<CommitmentWithEur, 'refundEur' | 'periodUnit' | 'periodCount'>,
): number {
  if (c.refundEur === null) return 0
  return monthlyEquivalent({ amount: c.refundEur, periodUnit: c.periodUnit, periodCount: c.periodCount })
}

/**
 * What a commitment list offers to be ordered on. The monthly equivalent is
 * the default and stays it: "what costs me the most" is the question the
 * review exists for, and a billing amount alone cannot answer it, a yearly
 * plan and a monthly one not being comparable as declared.
 *
 * Every money criterion ranks on euros, never on the declared amount: a plan
 * billed in dollars placed among euro ones by its face value would be ranked
 * by its currency as much as by its cost. What was never priced sorts last
 * rather than as zero, which would read as the cheapest.
 */
export type CommitmentSortField = 'label' | 'amount' | 'monthly' | 'next' | 'remaining'

export const COMMITMENT_SORTS: SortFields<CommitmentSortField> = {
  label: 'asc',
  amount: 'desc',
  monthly: 'desc',
  // Soonest first: a due date is read as what comes next, not as a ranking.
  next: 'asc',
  remaining: 'desc',
}

export const DEFAULT_COMMITMENT_SORT: SortChoice<CommitmentSortField> = {
  field: 'monthly',
  direction: 'desc',
}

/**
 * A financing is read by what falls next, which is how a plan is followed: its
 * cost is known from the day it was signed, its calendar is what moves.
 */
export const DEFAULT_FINANCING_SORT: SortChoice<CommitmentSortField> = {
  field: 'next',
  direction: 'asc',
}

type SortableCommitment = CommitmentWithEur & { progress?: FinancingProgress | null }

function commitmentKey(c: SortableCommitment, field: CommitmentSortField): string | number | null {
  switch (field) {
    case 'label':
      return c.label
    case 'amount':
      return c.amountEur === null ? null : Number(c.amountEur)
    case 'monthly':
      return c.amountEur === null ? null : monthlyEquivalentEur(c)
    case 'next':
      return c.nextDueOn
    case 'remaining':
      return c.progress?.remainingDueEur ?? null
  }
}

export function sortCommitments<T extends SortableCommitment>(
  commitments: T[],
  sort: SortChoice<CommitmentSortField> = DEFAULT_COMMITMENT_SORT,
): T[] {
  return sortBy(commitments, (c) => commitmentKey(c, sort.field), sort.direction)
}

/** One kind of line inside a means, with what it costs a month on its own. */
export interface CommitmentKind<T> {
  monthlyEur: number
  lines: T[]
}

/** What pays some of an account's commitments: one of its cards, or the account itself (`cardId` null). */
export interface CommitmentMeans<T> {
  cardId: string | null
  /** What these lines cost a month, in euros, summed the way the committed monthly cost is. */
  monthlyEur: number
  subscriptions: CommitmentKind<T>
  financings: CommitmentKind<T>
}

/** What one account has to cover, split by what pays it. */
export interface AccountCommitments<T> {
  accountId: string
  monthlyEur: number
  means: CommitmentMeans<T>[]
}

/**
 * The commitments grouped by the account they hit today, and inside each
 * account by what pays them: one group per card, one for what the account pays
 * directly. A card debits a single account, so the nesting is strict and no
 * line counts twice.
 *
 * Accounts and means rank on what they cost a month, the heaviest first: what
 * an account has to cover is the question the grouping answers, and no chosen
 * order changes it. Inside a means, subscriptions and financings stay apart,
 * each with its own total and in its own order: an open-ended cost and a plan
 * that ends are not read on the same criterion, and ranking one against the
 * other compares nothing.
 */
export function groupCommitments<T extends SortableCommitment>(
  commitments: T[],
  order: {
    subscriptions?: SortChoice<CommitmentSortField>
    financings?: SortChoice<CommitmentSortField>
  } = {},
): AccountCommitments<T>[] {
  const monthly = (lines: T[]) =>
    Math.round(lines.reduce((sum, c) => sum + monthlyEquivalentEur(c), 0) * 100) / 100
  const heaviestFirst = <G extends { monthlyEur: number }>(groups: G[]) =>
    sortBy(groups, (g) => g.monthlyEur, 'desc')
  const kind = (lines: T[], sort: SortChoice<CommitmentSortField>): CommitmentKind<T> => ({
    monthlyEur: monthly(lines),
    lines: sortCommitments(lines, sort),
  })

  return heaviestFirst(
    [...Map.groupBy(commitments, (c) => c.accountId)].map(([accountId, lines]) => ({
      accountId,
      monthlyEur: monthly(lines),
      means: heaviestFirst(
        [...Map.groupBy(lines, (c) => c.cardId)].map(([cardId, paid]) => ({
          cardId,
          monthlyEur: monthly(paid),
          subscriptions: kind(
            paid.filter((c) => c.kind !== 'financing'),
            order.subscriptions ?? DEFAULT_COMMITMENT_SORT,
          ),
          financings: kind(
            paid.filter((c) => c.kind === 'financing'),
            order.financings ?? DEFAULT_FINANCING_SORT,
          ),
        })),
      ),
    })),
  )
}

export interface PendingOccurrence {
  commitment: Commitment
  dueOn: string
  /**
   * What this occurrence is expected to be. It is the commitment's amount for a
   * subscription, and the scheduled installment for a financing, which is the
   * point of storing a schedule: the third installment may differ from the
   * first.
   */
  amount: number
  /**
   * The account it will hit: the one in force on its own date, which is not
   * always the one the commitment hits today. An occurrence left pending across
   * a move is exactly the case that used to land on the wrong account.
   */
  accountId: string
  /**
   * Investment plan only: where the money goes, and what it buys there. An
   * occurrence of a plan is a transfer plus a purchase, so both interfaces need
   * both before they can ask for the one thing that cannot be derived, the
   * quantity bought.
   */
  placement: { targetAccountId: string; assetId: string } | null
  /**
   * Not at its date yet, as of the day asked for. Listed so it can be
   * confirmed early, at the day the money really moved, not because it is
   * owed. Never true of a financing installment, which waits for its date.
   */
  ahead: boolean
}

/** The placement side of an occurrence, for the one kind that has one. */
function placementOf(commitment: Commitment): PendingOccurrence['placement'] {
  return commitment.kind === 'investment_plan'
    ? { targetAccountId: commitment.targetAccountId!, assetId: commitment.assetId! }
    : null
}

/**
 * The last day an occurrence may fall on and still be listed on a given day:
 * the end of the period after the current one. An occurrence of a monthly or
 * yearly commitment is about a calendar month, the one its due date falls in
 * and the one its movement is attached to, so its next period is the next
 * month, whatever the day. A weekly one has no month: its next period is the
 * next span of weeks.
 */
function listingHorizon(on: string, unit: PeriodUnit, count: number): string {
  return unit === 'week' ? addPeriod(on, 'week', count) : endOfMonth(addPeriod(on, 'month', 1))
}

/**
 * Occurrences to decide on as of a date, oldest first: the ones that reached
 * their date and, for an open-ended commitment, those of the coming period.
 *
 * A subscription is open-ended, so its occurrences are expanded from
 * next_due_on. A financing has a written schedule, so its own rows are read:
 * that is the only way an uneven plan can be confirmed for what it is. Its
 * lines stop at the date: an installment is dated by contract, and one paid
 * early stays the line of its date.
 *
 * The coming period is listed because an occurrence belongs to a period, not
 * to a day: a subscription is not debited on the same day every month, a
 * salary less so. Paid before its period opens, the fact is known and has
 * nowhere to go otherwise but a hand-declared movement, which leaves the
 * occurrence pending and claims it a second time on its date. Listed ahead,
 * it is confirmed at its real date and counts in its own month (see
 * confirmNextOccurrence). One period ahead and no more. The list reads in the
 * order it is settled: what confirmNextOccurrence settles is always the
 * oldest, so a later occurrence waits for the ones before it.
 */
export async function pendingOccurrences(userId: string, until?: string): Promise<PendingOccurrence[]> {
  const today = await currentDayOf(userId)
  return await pendingOccurrencesOn(userId, today, until ?? today)
}

/** The same list for a service that has already read the day. */
export async function pendingOccurrencesOn(
  userId: string,
  today: string,
  limit: string,
): Promise<PendingOccurrence[]> {
  const sql = db()
  const active = await listCommitmentsDs(sql, userId, { on: today, activeOnly: true })
  const pending: PendingOccurrence[] = []
  for (const commitment of active) {
    const timeline = await accountTimeline(sql, commitment.id)
    if (commitment.kind === 'financing') {
      for (const installment of await dueInstallments(sql, commitment.id, limit))
        pending.push({
          commitment,
          dueOn: installment.dueOn,
          amount: Number(installment.amount),
          accountId: accountAt(timeline, installment.dueOn),
          placement: null,
          ahead: false,
        })
      continue
    }
    const horizon = listingHorizon(limit, commitment.periodUnit, commitment.periodCount)
    let dueOn = commitment.nextDueOn
    while (dueOn <= horizon) {
      pending.push({
        commitment,
        dueOn,
        amount: Number(commitment.amount),
        accountId: accountAt(timeline, dueOn),
        placement: placementOf(commitment),
        ahead: dueOn > limit,
      })
      dueOn = addPeriod(dueOn, commitment.periodUnit, commitment.periodCount)
    }
  }
  pending.sort((a, b) => a.dueOn.localeCompare(b.dueOn))
  return pending
}

/** What confirming an occurrence wrote: always a movement, plus the purchase a placement funded. */
export interface ConfirmedOccurrence {
  movement: Movement
  /** The buy an investment plan's occurrence also wrote, in the same transaction. */
  operation: InvestmentOperation | null
}

/**
 * Turns the next expected occurrence into a real movement and advances the
 * commitment, in one transaction. Amount and date can be overridden when
 * reality differed (that divergence is how silent price bumps get noticed,
 * but recording the truth always wins).
 *
 * `updateReference` says the divergence is not a one-off: the commitment's
 * amount becomes the confirmed one and a dated price_changed event records it.
 * A salary moves for a month (a short month, a bonus) or for good (a raise),
 * and only the person confirming knows which, so it is asked, not guessed.
 * Both writes share this transaction: a recorded raise without its movement,
 * or the reverse, would be worse than either.
 *
 * An investment plan's occurrence is two writes rather than one: the internal
 * transfer that funds it, and the purchase it paid for. Both land here or
 * neither, which is what makes them one event instead of the two unrelated
 * gestures this replaces. It is the one kind whose confirmation cannot be a
 * yes/no: the quantity bought is required, see `quantity`.
 */
export async function confirmNextOccurrence(
  userId: string,
  id: string,
  overrides: {
    amount?: number
    happenedOn?: string
    updateReference?: boolean
    /**
     * Foreign-currency commitment only: the euros the bank actually moved,
     * when the statement shows them. Omitted, the movement's counter-value is
     * computed at the occurrence day's rate, like any declared movement.
     */
    eurAmount?: number
    /**
     * Investment plan only, and required there: how many units the order
     * actually bought. It is never derived from the amount, because the order
     * executes at an intraday price that no daily close reproduces: computing
     * the quantity from a close would write an average cost that is wrong from
     * the first occurrence and drifts further with every one after it.
     */
    quantity?: number
    /**
     * Investment plan only: what was really invested, when it is not the whole
     * instalment. A broker that does not buy fractions leaves the remainder in
     * the account's cash, which is where it truly sits. Omitted, the purchase
     * is the instalment: order fees belong in it, so the average cost that
     * comes out matches the broker's own.
     */
    investedAmount?: number
  } = {},
  history?: HistoryFetcher,
): Promise<ConfirmedOccurrence> {
  const today = await currentDayOf(userId)
  const needs = (sql: Executor) => occurrenceRateNeeds(sql, userId, id, today, overrides)
  return await writeAtRates(needs, history, async (tx, rates) => {
    const commitment = await getCommitmentForUpdate(tx, userId, id, today)
    if (!commitment) throw new DomainError('commitment_not_found', `No commitment ${id} for this user`)
    if (commitment.cancelledOn) throw new DomainError('cancelled', 'This commitment is cancelled')
    // A financing settles the next line of its written schedule, which carries
    // its own date and amount; a subscription has no schedule to consume.
    const installment =
      commitment.kind === 'financing' ? await nextPendingInstallment(tx, commitment.id) : undefined
    if (commitment.kind === 'financing' && !installment)
      throw new DomainError('financing_settled', 'Every installment of this financing is already paid')

    const expected = installment ? Number(installment.amount) : Number(commitment.amount)
    const outgoing = commitment.direction === 'outgoing'
    const plan = commitment.kind === 'investment_plan'
    // The one thing the app cannot know and cannot guess. Refused before
    // anything is written, so a plan never advances on a half-declaration.
    if (plan && !(overrides.quantity && overrides.quantity > 0))
      throw new DomainError(
        'needs_quantity',
        'A scheduled placement buys at the price the order executed at, which no daily close reproduces: pass the quantity the broker shows',
      )
    const happenedOn = overrides.happenedOn ?? installment?.dueOn ?? commitment.nextDueOn
    const dueOn = installment?.dueOn ?? commitment.nextDueOn
    // An occurrence is about the month it was due, not the month it was paid.
    // A salary due on the 31st and confirmed on the 2nd belongs to the month
    // it pays for, and a rent due on the 1st was paid at the end of the month
    // before: re-typing that month on every salary and every rent would undo
    // the point of the field. Written only when the two months differ, so the
    // default stays unmaterialised and an ordinary occurrence keeps following
    // its date.
    // A placement's occurrence is an internal transfer, which enters no period
    // total: there is no month for it to be about, and declaring one is refused.
    const accrualMonth = plan || dueOn.slice(0, 7) === happenedOn.slice(0, 7) ? undefined : dueOn.slice(0, 7)
    // The account is the one in force on the day the money moved, not the one
    // the commitment hits now: an occurrence confirmed after a move left the
    // old account, and writing it on the new one falsifies both balances.
    const accountId = accountAt(await accountTimeline(tx, commitment.id), happenedOn)
    // Billed to a card, the occurrence is a purchase on it, dated on the day
    // the card debits it. A card pays from its own account only: an occurrence
    // landing on another one after a move is paid without it.
    const card = commitment.cardId ? await getCard(tx, userId, commitment.cardId) : undefined
    const cardId = card?.accountId === accountId ? card.id : undefined
    const movement = await declareMovementIn(
      tx,
      userId,
      {
        happenedOn,
        // The occurrence's amount is in the commitment's currency: billed 10
        // USD, confirmed 10 USD, and the movement converts like any other.
        amount: overrides.amount ?? expected,
        currency: commitment.currency !== 'EUR' ? commitment.currency : undefined,
        eurAmount: overrides.eurAmount,
        // A placement moves money between two accounts of the same person, so
        // both endpoints are accounts and the movement is a transfer. The other
        // kinds have an actor on the side the money comes from or goes to.
        sourceAccountId: outgoing ? accountId : undefined,
        targetActorId: outgoing && !plan ? commitment.actorId! : undefined,
        sourceActorId: outgoing ? undefined : commitment.actorId!,
        targetAccountId: plan ? commitment.targetAccountId! : outgoing ? undefined : accountId,
        categoryId: commitment.categoryId ?? undefined,
        activityId: commitment.activityId,
        commitmentId: commitment.id,
        accrualMonth,
        cardId,
      },
      rates,
    )
    await throughModule(() => recordPayment(tx, userId, commitment.id, movement.id))
    // Partly paid back per occurrence: every occurrence is an ordinary advance
    // on those shares, refunded and closed like any other.
    await setMovementSharesIn(tx, userId, movement, await occurrenceShares(tx, commitment.id, movement))
    const confirmedAmount = overrides.amount ?? expected
    // The purchase the transfer paid for. Its amount is the instalment unless
    // the broker invested less (it does not buy fractions): the remainder then
    // stays in the account's cash, which is where it sits at the broker too.
    const operation = plan
      ? await recordOperationIn(
          tx,
          userId,
          {
            accountId: commitment.targetAccountId!,
            assetId: commitment.assetId!,
            type: 'buy',
            quantity: overrides.quantity,
            amount: overrides.investedAmount ?? confirmedAmount,
            operatedOn: movement.happenedOn,
          },
          { movementId: movement.id },
        )
      : null

    if (installment) {
      // The schedule records what was really paid, and when: the remaining due
      // (the sum of the unpaid lines) stays exact without recomputing anything,
      // and a settled line reads as the payment it was. Paid with a deferred
      // card, the installment was charged on its purchase day, whatever day
      // the statement debits the account.
      await settleInstallment(tx, installment.id, movement.id, {
        amount: confirmedAmount,
        on: movement.purchasedOn ?? movement.happenedOn,
      })
      const next = await nextPendingInstallment(tx, commitment.id)
      await updateCommitment(tx, userId, id, today, { nextDueOn: next?.dueOn ?? installment.dueOn })
      return { movement, operation }
    }

    const becomesTheNorm = overrides.updateReference === true && confirmedAmount !== Number(commitment.amount)
    await updateCommitment(tx, userId, id, today, {
      nextDueOn: addPeriod(commitment.nextDueOn, commitment.periodUnit, commitment.periodCount),
      ...(becomesTheNorm ? { amount: confirmedAmount } : {}),
    })
    if (becomesTheNorm)
      await insertCommitmentEvent(
        tx,
        id,
        movement.purchasedOn ?? movement.happenedOn,
        'price_changed',
        confirmedAmount,
        null,
        null,
        commitment.currency,
      )
    return { movement, operation }
  })
}

/**
 * The rate the next occurrence converts at. Confirmed by someone else before the
 * transaction locks the commitment, that occurrence is no longer the next one,
 * and writeAtRates reads the rate of the one that is.
 */
async function occurrenceRateNeeds(
  sql: Executor,
  userId: string,
  id: string,
  today: string,
  overrides: { happenedOn?: string; eurAmount?: number },
): Promise<RateNeed[]> {
  const commitment = await getCommitment(sql, userId, id, today)
  // A placement moves euros between two accounts: it converts nothing.
  if (!commitment || commitment.currency === 'EUR' || commitment.kind === 'investment_plan') return []
  const due =
    commitment.kind === 'financing'
      ? (await listInstallments(sql, id)).find((installment) => installment.movementId === null)
      : undefined
  return rateNeedsOf({
    happenedOn: overrides.happenedOn ?? due?.dueOn ?? commitment.nextDueOn,
    currency: commitment.currency,
    eurAmount: overrides.eurAmount,
  })
}

/**
 * Advances past an occurrence that will not happen (paused service, free
 * month, a placement suspended for a month). On a financing this is refused: a
 * written plan does not lose an installment silently, either it was paid
 * (confirm) or the plan changed, which is a different, explicit act.
 */
export async function skipNextOccurrence(userId: string, id: string): Promise<Commitment> {
  const sql = db()
  return await sql.begin(async (tx) => {
    const today = await currentDayOf(userId, tx)
    const commitment = await getCommitmentForUpdate(tx, userId, id, today)
    if (!commitment) throw new DomainError('commitment_not_found', `No commitment ${id} for this user`)
    if (commitment.cancelledOn) throw new DomainError('cancelled', 'This commitment is cancelled')
    if (commitment.kind === 'financing')
      throw new DomainError(
        'cannot_skip_financing',
        'A financing installment is owed: confirm it, or close the financing',
      )
    const updated = await updateCommitment(tx, userId, id, today, {
      nextDueOn: addPeriod(commitment.nextDueOn, commitment.periodUnit, commitment.periodCount),
    })
    return updated!
  })
}

/** The written plan of a financing, in contractual order. */
export async function financingSchedule(userId: string, id: string) {
  const sql = db()
  const commitment = await getCommitment(sql, userId, id, await currentDayOf(userId, sql))
  if (!commitment) throw new DomainError('commitment_not_found', `No commitment ${id} for this user`)
  return await listInstallments(sql, id)
}

/** One line of a revised plan: an installment being kept, or a new one. */
export interface ScheduleRevisionLine {
  /** Id of the installment this line keeps. Omitted for an added one. */
  id?: string
  dueOn: string
  amount: number
}

/**
 * Rewrites the plan of an existing financing: a date pushed back, a
 * renegotiated amount, an installment added or dropped. A written plan that
 * cannot be corrected is worse than no plan at all, because the remaining due
 * derives from it and would stay wrong forever.
 *
 * The revision is the whole plan, not a patch: the caller sends the lines it
 * wants, keeping an id for each one it keeps, and their order becomes the
 * contractual order. What that implies:
 *
 * - the total owed follows the plan (it is its sum), so a settlement or a
 *   commercial gesture is expressible instead of requiring a new financing;
 * - a settled installment carries what really left the account, so revising
 *   its amount corrects its movement too, and dropping the line deletes that
 *   movement: a plan without the installment must not keep what paid it;
 * - everything the financing derives (installment count, total, nominal
 *   amount, next due date) is recomputed from the rows, once, at the end.
 */
export async function reviseSchedule(
  userId: string,
  id: string,
  lines: ScheduleRevisionLine[],
  history?: HistoryFetcher,
): Promise<Commitment> {
  const today = await currentDayOf(userId)
  const needs = (sql: Executor) => revisionRateNeeds(sql, userId, id, today, lines)
  return await writeAtRates(needs, history, async (tx, rates) => {
    const commitment = await getCommitmentForUpdate(tx, userId, id, today)
    if (!commitment) throw new DomainError('commitment_not_found', `No commitment ${id} for this user`)
    if (commitment.kind !== 'financing')
      throw new DomainError('not_a_financing', 'Only a financing carries a written schedule')
    if (lines.length === 0)
      throw new DomainError(
        'schedule_empty',
        'A financing keeps at least one installment: close it instead of emptying its plan',
      )

    const current = await listInstallmentsForUpdate(tx, id)
    const known = new Map(current.map((installment) => [installment.id, installment]))
    const kept = new Set<string>()
    for (const line of lines) {
      if (line.id === undefined) continue
      if (!known.has(line.id))
        throw new DomainError('installment_not_found', `No installment ${line.id} in this financing`)
      if (kept.has(line.id))
        throw new DomainError('installment_repeated', `Installment ${line.id} appears twice in the revision`)
      kept.add(line.id)
    }

    // A dropped line takes its movement with it: leaving the movement behind
    // would keep charging an installment the plan no longer has.
    const dropped = current.filter((installment) => !kept.has(installment.id))
    for (const installment of dropped)
      if (installment.movementId) await deleteMovementIn(tx, userId, installment.movementId)
    await deleteInstallments(
      tx,
      dropped.map((installment) => installment.id),
    )

    // Positions are renumbered from the given order, so the old ones are moved
    // out of the way first: the (commitment, position) unique index is checked
    // row by row, not at commit time.
    const highest = current.reduce((max, installment) => Math.max(max, installment.position), 0)
    await shiftPositions(tx, id, highest + lines.length)

    const added: NewInstallment[] = []
    for (const [index, line] of lines.entries()) {
      const position = index + 1
      if (line.id === undefined) {
        added.push({ position, dueOn: line.dueOn, amount: line.amount })
        continue
      }
      await updateInstallmentPlan(tx, line.id, { position, dueOn: line.dueOn, amount: line.amount })
      const existing = known.get(line.id)!
      // A settled line and its movement say the same thing, whichever side is
      // edited: revising one carries the correction over to the other.
      const amountChanged = Number(existing.amount) !== line.amount
      if (existing.movementId && (amountChanged || existing.dueOn !== line.dueOn))
        // The plan is written in the commitment's currency, so on a foreign
        // one a changed amount redeclares the paid side and the euros are
        // reconverted at the day's rate. A date moved alone keeps the euros:
        // what the bank did is not rewritten for a calendar fix (same rule as
        // fix_movement), and an old line stays revisable even when the stored
        // rate history no longer covers its day.
        await correctMovementIn(
          tx,
          userId,
          existing.movementId,
          {
            ...(amountChanged
              ? {
                  amount: line.amount,
                  currency: commitment.currency !== 'EUR' ? commitment.currency : undefined,
                }
              : {}),
            happenedOn: line.dueOn,
          },
          rates,
        )
    }
    await insertInstallments(tx, id, added)

    await resyncFinancing(tx, id)
    const revised = (await getCommitment(tx, userId, id, today))!
    // A plan revised below what others owe of it would leave them owing more
    // than was paid: the shares are checked against the new total.
    await setCommitmentSharesIn(tx, userId, revised, undefined)
    return revised
  })
}

/** The rates a revision converts at: one per paid line whose amount changes, on the day it now states. */
async function revisionRateNeeds(
  sql: Executor,
  userId: string,
  id: string,
  today: string,
  lines: ScheduleRevisionLine[],
): Promise<RateNeed[]> {
  const commitment = await getCommitment(sql, userId, id, today)
  if (!commitment || commitment.currency === 'EUR') return []
  const known = new Map((await listInstallments(sql, id)).map((installment) => [installment.id, installment]))
  return lines.flatMap((line) => {
    const existing = line.id === undefined ? undefined : known.get(line.id)
    if (!existing?.movementId || Number(existing.amount) === line.amount) return []
    return [{ currency: commitment.currency, on: line.dueOn }]
  })
}
