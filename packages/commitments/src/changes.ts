import type { CalendarDate, PeriodUnit } from '@abacus/kernel'
import { accountOf, actorOf, categoryOf, type RateLookup, type RateNeed } from '@abacus/ledger'
import { compact, type Executor, Refusal } from '@abacus/platform'
import { currencyNeeds } from './declare.ts'
import {
  type Commitment,
  commitmentOf,
  holdCommitment,
  recordAccountChanged,
  recordCancelled,
  recordJudgmentChanged,
  recordPriceChanged,
} from './rows.ts'
import {
  billingCurrency,
  kept,
  requireCardFor,
  requireInvestmentAccount,
  requireLabel,
  requireNextDay,
  requireNote,
  requirePeriodCount,
  requirePeriodUnit,
  sameAccount,
  toCents,
} from './rules.ts'
import type { Judgment } from './vocabulary.ts'

/**
 * What a commitment says of itself, once it exists: anything absent keeps its
 * value, null clears it.
 *
 * Three things are not here. The amount and the account change on a day, and
 * what they were before stays true: `changeAmount` and `moveAccount`. An expense
 * turned into an income is another commitment: its own past would contradict it.
 */
export interface CommitmentEdit {
  label?: string
  actorId?: string
  categoryId?: string | null
  periodUnit?: PeriodUnit
  periodCount?: number
  engagedUntil?: CalendarDate | null
  /** Investment plan only: the account it feeds from its next occurrence. */
  targetAccountId?: string
  /** An expense only: the card it is billed to, null for a direct debit. */
  cardId?: string | null
}

/** Writes on a commitment, and reads it back as it stands today. */
async function update(
  tx: Executor,
  userId: string,
  id: string,
  row: Partial<Commitment>,
  today: CalendarDate,
): Promise<Commitment> {
  await tx`
    update commitments.commitment set ${tx(row)}, updated_at = now() where user_id = ${userId} and id = ${id}
  `
  return await commitmentOf(tx, userId, id, today)
}

/**
 * Whether a plan leaves that account on any day: the one it was declared on, one
 * it moved to since, or one it is announced on. An occurrence confirmed late
 * still leaves the account of its day.
 */
async function leaves(tx: Executor, id: string, accountId: string): Promise<boolean> {
  // Of two moves said for one day, the last one counts.
  const [row] = await tx<[{ leaves: boolean }]>`
    select exists (
      select from commitments.commitment where id = ${id} and account_id = ${accountId}
      union all
      select from (
        select distinct on (occurred_on) account_id from commitments.commitment_event
        where commitment_id = ${id} and type = 'account_changed'
        order by occurred_on, created_at desc
      ) moved where account_id = ${accountId}
    ) as leaves
  `
  return row.leaves
}

/**
 * Corrects a commitment, from its next occurrence on: the movements it already
 * produced say what happened, and stay.
 *
 * Refuses with `commitment_not_found`, `actor_not_found`, what its kind does not
 * have (`financing_has_no_lock_in`, `placement_has_no_actor`, `not_a_placement`),
 * a target that is no open investment account or one the plan leaves
 * (`same_account`), what a card cannot be, `category_not_found`, `bad_label`,
 * `bad_period` and `bad_day`.
 */
export async function editCommitment(
  tx: Executor,
  userId: string,
  id: string,
  edit: CommitmentEdit,
  today: CalendarDate,
): Promise<Commitment> {
  const commitment = await holdCommitment(tx, userId, id, today)
  const { kind } = commitment
  const { label, actorId, categoryId, engagedUntil, targetAccountId, cardId, periodUnit, periodCount } = {
    ...commitment,
    ...compact(edit),
  }
  if (edit.actorId !== undefined) await actorOf(tx, userId, edit.actorId)
  if (kind === 'financing' && edit.engagedUntil)
    throw new Refusal(
      'financing_has_no_lock_in',
      'A financing ends at its last installment: it carries no lock-in date',
    )
  if (kind === 'investment_plan' && (edit.actorId !== undefined || edit.categoryId || edit.engagedUntil))
    throw new Refusal(
      'placement_has_no_actor',
      'A scheduled placement pays nobody: it carries no actor, no category and no lock-in date',
    )
  if (edit.targetAccountId !== undefined) {
    if (kind !== 'investment_plan')
      throw new Refusal('not_a_placement', 'Only a scheduled placement feeds an investment account')
    await requireInvestmentAccount(tx, userId, edit.targetAccountId)
    if (edit.targetAccountId === commitment.accountId) throw sameAccount()
  }
  if (edit.cardId) await requireCardFor(tx, userId, edit.cardId, commitment)
  if (edit.categoryId) await categoryOf(tx, userId, edit.categoryId)
  if (edit.targetAccountId !== undefined && (await leaves(tx, id, edit.targetAccountId))) throw sameAccount()

  // Only what changes is held to its bounds: a commitment recorded before they
  // existed is still corrected on everything else.
  if (label !== commitment.label) requireLabel(label)
  const newUnit = periodUnit !== commitment.periodUnit
  const newCount = periodCount !== commitment.periodCount
  if (newUnit) requirePeriodUnit(periodUnit)
  if (newCount) requirePeriodCount(periodCount)
  // The days of a financing are written, never counted from its period.
  if ((newUnit || newCount) && kind !== 'financing')
    requireNextDay(commitment.nextDueOn, periodUnit, periodCount)

  const row = { label, actorId, categoryId, engagedUntil, targetAccountId, cardId, periodUnit, periodCount }
  return await update(tx, userId, id, row, today)
}

/**
 * Says what the person makes of a subscription. Without a note, the one it has
 * stays: judging again from a list does not erase what was written. A note
 * emptied is none. Refuses with `commitment_not_found`, `not_a_subscription` and
 * `note_too_long`.
 */
export async function setJudgment(
  tx: Executor,
  userId: string,
  id: string,
  judgment: Judgment,
  note: string | undefined,
  today: CalendarDate,
): Promise<Commitment> {
  const { kind } = await holdCommitment(tx, userId, id, today)
  if (kind !== 'subscription') throw new Refusal('not_a_subscription', 'Only subscriptions carry a judgment')
  const said = note?.trim()
  if (said !== undefined) requireNote(said)
  await recordJudgmentChanged(tx, id, { on: today, judgment, note: said })
  const row = { judgment, ...(said !== undefined && { judgmentNote: said || null }) }
  return await update(tx, userId, id, row, today)
}

/**
 * Moves what a commitment hits to another account, from a day. The day is often
 * known in advance, and an occurrence confirmed late lands on the account of its
 * own day: movements already declared are left alone. Saying a move again for the
 * same day corrects it.
 *
 * Refuses with `commitment_not_found`, `account_not_found`, and `same_account`
 * for the account a plan feeds.
 */
export async function moveAccount(
  tx: Executor,
  userId: string,
  id: string,
  accountId: string,
  effectiveOn: CalendarDate,
  today: CalendarDate,
): Promise<Commitment> {
  const { targetAccountId } = await holdCommitment(tx, userId, id, today)
  await accountOf(tx, userId, accountId)
  if (accountId === targetAccountId) throw sameAccount()
  await recordAccountChanged(tx, id, { on: effectiveOn, accountId })
  return await commitmentOf(tx, userId, id, today)
}

/**
 * The rate a new price asks for, to read before the transaction: none while the
 * currency stays, so that a plain price change does not depend on the network.
 */
export async function priceRateNeeds(
  sql: Executor,
  userId: string,
  id: string,
  currency: string | undefined,
  today: CalendarDate,
): Promise<RateNeed[]> {
  if (currency === undefined) return []
  const [billed] = await sql<{ currency: string }[]>`
    select currency from commitments.commitment where user_id = ${userId} and id = ${id}
  `
  return !billed || currency.toUpperCase() === billed.currency ? [] : currencyNeeds(currency, today)
}

/**
 * Changes what an occurrence costs, and the currency it is said in, from the
 * next one on. The history keeps the day of the change and each price in the
 * currency of its time. Gives the commitment before and after: what others owe
 * of it is checked against both by whoever knows it.
 *
 * A financing has no price of its own: its schedule says what each installment
 * costs, and is revised instead.
 *
 * Refuses with `commitment_not_found`, what a currency cannot be, on a financing
 * `financing_keeps_currency` or `financing_price_is_its_schedule`, on a plan
 * `plan_stays_eur`, and `bad_amount`. `rates` gives what `priceRateNeeds` asked
 * for.
 */
export async function changeAmount(
  tx: Executor,
  userId: string,
  id: string,
  said: { amount: string; currency?: string; effectiveOn: CalendarDate },
  today: CalendarDate,
  rates: RateLookup,
): Promise<{ before: Commitment; after: Commitment }> {
  const before = await holdCommitment(tx, userId, id, today)
  const changed = said.currency !== undefined && said.currency.toUpperCase() !== before.currency
  const currency = changed ? billingCurrency(said.currency, today, rates) : before.currency
  if (before.kind === 'financing')
    throw changed
      ? new Refusal(
          'financing_keeps_currency',
          'A financing schedule is written in its currency: it does not change mid-plan',
        )
      : new Refusal(
          'financing_price_is_its_schedule',
          'What an installment costs is written in the schedule: revise the schedule',
        )
  if (changed && before.kind === 'investment_plan' && currency !== 'EUR')
    throw new Refusal('plan_stays_eur', 'A scheduled placement moves euros between two accounts')
  const amount = kept(toCents(said.amount))
  await recordPriceChanged(tx, id, { on: said.effectiveOn, amount, currency })
  return { before, after: await update(tx, userId, id, { amount, currency }, today) }
}

/**
 * Ends a commitment on a day: nothing is expected of it any more. Refuses with
 * `commitment_not_found`, `already_cancelled`, and `financing_settled` for a
 * financing paid off, which ended the day its last installment was paid.
 */
export async function cancelCommitment(
  tx: Executor,
  userId: string,
  id: string,
  on: CalendarDate,
  today: CalendarDate,
): Promise<Commitment> {
  const { cancelledOn, settledOn } = await holdCommitment(tx, userId, id, today)
  if (cancelledOn) throw new Refusal('already_cancelled', 'This commitment is already cancelled')
  if (settledOn)
    throw new Refusal(
      'financing_settled',
      `This financing was paid off on ${settledOn}: it is already closed`,
    )
  await recordCancelled(tx, id, { on })
  return await update(tx, userId, id, { cancelledOn: on }, today)
}
