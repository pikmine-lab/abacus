import { type Commitment, commitmentsOf, type ListedCommitment, monthlyEquivalent } from '@abacus/commitments'
import { add, amountOf, type CalendarDate, convert, money, type Rate, round, subtract } from '@abacus/kernel'
import { getMovements, type LedgerMovement } from '@abacus/ledger'
import type { Executor } from '@abacus/platform'
import { NOTHING, read } from './cents.ts'
import { type PlanLine, plansOf, type ShareState, sharesOn } from './rows.ts'
import { type AdvanceFilter, claimState, shareProgress, shareState } from './vocabulary.ts'

/**
 * What others still owe, and what the commitments should bring back. None of it
 * ever comes off a cost: what is expected is said beside it, a net only
 * deducting money that has moved.
 */

/** A claim still awaited, with what it was advanced on and what its plan says on the day it is read for. */
export interface OpenClaim extends ShareState {
  remaining: string
  /** The expense it was advanced on, or the financing it is a claim on the total of: one of the two. */
  movement: LedgerMovement | null
  commitment: Commitment | null
  /** Where its refunds land: the account that paid, or the one the financing hits that day. */
  accountId: string
  plan: PlanLine[]
  /** The first line of the plan not covered yet, with what is left of it; null without a plan. */
  nextDue: PlanLine | null
  /** What the plan expected by that day and has not come back: "0.00" when on time, or without a plan. */
  late: string
}

/**
 * Every claim still awaited on a day, one per person and per thing advanced: an
 * expense several people owe on is as many claims, each paid back and late on
 * its own. A share of each occurrence is a rule, never awaited itself: its
 * occurrences are, on their expenses.
 *
 * The oldest first: by the day of the purchase, or of the next installment of
 * the financing, then in the order they were stated. Seven queries at most,
 * however many there are.
 */
export async function openClaims(sql: Executor, userId: string, on: CalendarDate): Promise<OpenClaim[]> {
  const awaited = await sql<{ id: string }[]>`
    select id from recoveries.advance_share where user_id = ${userId} and not per_occurrence and not closed
  `
  const shares = (await sharesOn(sql, userId, { ids: awaited.map(({ id }) => id) })).filter(
    (share) => shareState(share) === 'open',
  )
  const movements = new Map(
    (
      await getMovements(
        sql,
        userId,
        shares.flatMap(({ movementId }) => movementId ?? []),
      )
    ).map((movement) => [movement.id, movement]),
  )
  const commitments = await commitmentsOf(
    sql,
    userId,
    shares.flatMap(({ commitmentId }) => commitmentId ?? []),
    on,
  )
  const plans = await plansOf(
    sql,
    userId,
    shares.map(({ id }) => id),
  )

  const claims = shares.flatMap((share): { claim: OpenClaim; since: CalendarDate }[] => {
    const movement = movements.get(share.movementId ?? '') ?? null
    const commitment = commitments.get(share.commitmentId ?? '') ?? null
    const accountId = movement?.sourceAccountId ?? commitment?.accountId
    const since = movement?.purchasedOn ?? movement?.happenedOn ?? commitment?.nextDueOn
    // Deleted since the shares were read, and its shares with it.
    if (!accountId || !since) return []
    const plan = plans.get(share.id) ?? []
    const remaining = amountOf(subtract(read(share.amount), read(share.refunded)))
    const progress = shareProgress(share, plan, on)
    return [{ claim: { ...share, remaining, movement, commitment, accountId, plan, ...progress }, since }]
  })
  return claims
    .toSorted((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : 0))
    .map(({ claim }) => claim)
}

/** What is left of all these claims together, in euros as each of them is. */
export function owedInAll(claims: readonly Pick<OpenClaim, 'remaining'>[]): string {
  return amountOf(claims.reduce((sum, { remaining }) => add(sum, read(remaining)), NOTHING))
}

/**
 * The movements on one side of what is owed, in no order: the expenses whose
 * claims stand in one state, as `claimState` says it, or the incomes that pay a
 * share back. Four queries at most, however many there are.
 */
export async function claimsAmong(sql: Executor, userId: string, filter: AdvanceFilter): Promise<string[]> {
  if (filter === 'refunds') {
    const refunds = await sql<{ id: string }[]>`
      select r.movement_id as id
      from recoveries.refund r join recoveries.advance_share s on s.id = r.share_id
      where s.user_id = ${userId}
    `
    return refunds.map(({ id }) => id)
  }
  const owed = await sql<{ id: string }[]>`
    select id from recoveries.advance_share where user_id = ${userId} and movement_id is not null
  `
  const shares = await sharesOn(sql, userId, { ids: owed.map(({ id }) => id) })
  return [...Map.groupBy(shares, ({ movementId }) => movementId)].flatMap(([movementId, claims]) =>
    movementId && claimState(claims) === filter ? [movementId] : [],
  )
}

/** An amount in euros at the rate of its currency; null without one. */
function inEuros(amount: string, code: string, rate: Rate | null): string | null {
  if (code === 'EUR') return amount
  return rate ? amountOf(round(convert(money(amount, rate.from), rate))) : null
}

/**
 * What the shares owed on each occurrence should bring back, in euros, by
 * commitment: of each occurrence, and over a month. Null when nobody owes any,
 * or while no rate of its currency was ever stored. `monthly` adds up those that
 * still run. A claim on the total of a financing is not in it: it comes back on
 * its own plan, whatever the installments do.
 */
export function expectedBack(
  listed: readonly ListedCommitment[],
  shares: readonly ShareState[],
): { byId: Map<string, { each: string | null; monthly: string | null }>; monthly: string } {
  const owedOn = Map.groupBy(
    shares.filter(({ perOccurrence }) => perOccurrence),
    ({ commitmentId }) => commitmentId,
  )
  const total = (amounts: readonly string[]) =>
    amountOf(amounts.reduce((sum, amount) => add(sum, read(amount)), NOTHING))
  const byId = new Map(
    listed.map(({ id, currency, rate, periodUnit, periodCount }) => {
      const owed = owedOn.get(id)
      const each = owed ? inEuros(total(owed.map(({ amount }) => amount)), currency, rate) : null
      const monthly = each === null ? null : monthlyEquivalent(each, 'EUR', periodUnit, periodCount)
      return [id, { each, monthly }]
    }),
  )
  const running = listed.filter(({ cancelledOn, settledOn }) => !cancelledOn && !settledOn)
  return { byId, monthly: total(running.map(({ id }) => byId.get(id)?.monthly ?? '0')) }
}
