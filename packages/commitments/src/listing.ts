import { amountOf, type CalendarDate, convert, currency, money, type Rate, round, sum } from '@abacus/kernel'
import { latestRates } from '@abacus/market'
import type { Executor } from '@abacus/platform'
import { compareKeys, sortBy } from '@abacus/platform/sort'
import { monthlyEquivalent } from './figures.ts'
import { type Commitment, commitmentsOn } from './rows.ts'
import { type CommitmentSort, DEFAULT_COMMITMENT_SORT, DEFAULT_FINANCING_SORT } from './vocabulary.ts'

/**
 * The commitments of a person as lists show them: with what each is worth in
 * euros, how far a financing has gone, in an order, grouped by what pays them.
 *
 * Euros are those of the last rate stored, however old: a list never asks a
 * source. Whoever wants rates of the day brings them up to date first
 * (`refreshRates` of `@abacus/market`), outside any transaction.
 *
 * Lines, accounts and means that tie on what orders them keep one order, by
 * name then id: a line does not move because it was written last.
 */
export interface ListedCommitment extends Commitment {
  /** `amount` in euros; null while no rate of its currency was ever stored. */
  amountEur: string | null
  /** What it costs or brings a month, in euros; null like `amountEur`. */
  monthlyEur: string | null
  /** What `amountEur` was converted at: what else is billed in its currency converts the same. Null in euros. */
  rate: Rate | null
  /** Financing only. Amounts are in its own currency, but for `remainingDueEur`. */
  progress: {
    paid: number
    total: number
    paidAmount: string
    remainingDue: string
    remainingDueEur: string | null
    /** The oldest line still due; null once everything is paid. */
    nextAmount: string | null
  } | null
}

/** One kind of line inside a means, with what it costs a month on its own. */
export interface CommitmentsOfKind<T> {
  monthlyEur: string
  lines: T[]
}

/** What pays some of an account's commitments: one of its cards, or the account itself (`cardId` null). */
export interface CommitmentMeans<T> {
  cardId: string | null
  monthlyEur: string
  subscriptions: CommitmentsOfKind<T>
  financings: CommitmentsOfKind<T>
}

/** What one account has to cover, split by what pays it. */
export interface AccountCommitments<T> {
  accountId: string
  monthlyEur: string
  means: CommitmentMeans<T>[]
}

const EUR = currency('EUR')

/** Which commitments a list reads, as they stand `on` a day. */
export interface CommitmentSelection {
  on: CalendarDate
  /** Leaves out what is cancelled or paid off. */
  activeOnly: boolean
  /** Keeps what one card is billed. */
  cardId?: string
}

function selected(sql: Executor, userId: string, { on, activeOnly, cardId }: CommitmentSelection) {
  return sql`
    ${commitmentsOn(sql, on)}
    where c.user_id = ${userId}
    ${activeOnly ? sql`and c.cancelled_on is null and settled.settled_on is null` : sql``}
    ${cardId ? sql`and c.card_id = ${cardId}` : sql``}
  `
}

/** The currencies other than the euro the commitments a list reads bill in. */
export async function currenciesOf(
  sql: Executor,
  userId: string,
  selection: CommitmentSelection,
): Promise<string[]> {
  const rows = await sql<{ currency: string }[]>`
    select distinct currency from (${selected(sql, userId, selection)} and c.currency <> ${EUR}) read
    order by currency
  `
  return rows.map((row) => row.currency)
}

interface Schedule {
  commitmentId: string
  paid: number
  total: number
  paidAmount: string
  remainingDue: string
  nextAmount: string | null
  nextDueOn: CalendarDate | null
  /** The oldest line still due is not the first one still due in the order of the contract. */
  outOfOrder: boolean | null
}

async function schedulesOf(sql: Executor, commitmentIds: string[]): Promise<Map<string, Schedule>> {
  const rows = await sql<Schedule[]>`
    select commitment_id,
           count(*) filter (where movement_id is not null)::int as paid,
           count(*)::int as total,
           coalesce(sum(amount) filter (where movement_id is not null), 0)::numeric(14,2) as paid_amount,
           coalesce(sum(amount) filter (where movement_id is null), 0)::numeric(14,2) as remaining_due,
           (array_agg(amount order by due_on, position) filter (where movement_id is null))[1] as next_amount,
           (array_agg(due_on order by due_on, position) filter (where movement_id is null))[1] as next_due_on,
           (array_agg(position order by due_on, position) filter (where movement_id is null))[1]
             <> min(position) filter (where movement_id is null) as out_of_order
    from commitments.financing_installment
    where commitment_id = any(${commitmentIds})
    group by commitment_id
  `
  return new Map(rows.map((row) => [row.commitmentId, row]))
}

/** An amount in euros at the rate of its currency; null without one. */
function inEuros(amount: string, code: string, rates: Map<string, Rate>): string | null {
  if (code === EUR) return amount
  const rate = rates.get(code)
  return rate ? amountOf(round(convert(money(amount, rate.from), rate))) : null
}

/** By name, then id: what settles a tie, whichever way a list runs. */
function byName(a: Commitment, b: Commitment): number {
  return compareKeys(a.label, b.label) || compareKeys(a.id, b.id)
}

/** The commitments as they stand on a day, the next to fall first. Three queries, however many there are. */
export async function listWithProgress(
  sql: Executor,
  userId: string,
  selection: CommitmentSelection,
): Promise<ListedCommitment[]> {
  const rows = await sql<Commitment[]>`${selected(sql, userId, selection)}`
  const schedules = await schedulesOf(
    sql,
    rows.map((c) => c.id),
  )
  const rates = await latestRates(
    sql,
    rows.map((c) => c.currency).filter((code) => code !== EUR),
    selection.on,
  )

  const listed = rows.map((row): ListedCommitment => {
    const schedule = schedules.get(row.id)
    // A schedule written out of order by older code left on the financing the
    // first line due of the contract: the one to be paid is the oldest.
    const next = schedule?.outOfOrder ? { amount: schedule.nextAmount!, nextDueOn: schedule.nextDueOn! } : {}
    const commitment = { ...row, ...next }
    const amountEur = inEuros(commitment.amount, commitment.currency, rates)
    return {
      ...commitment,
      amountEur,
      monthlyEur:
        amountEur === null
          ? null
          : monthlyEquivalent(amountEur, EUR, commitment.periodUnit, commitment.periodCount),
      rate: rates.get(commitment.currency) ?? null,
      progress: schedule
        ? {
            paid: schedule.paid,
            total: schedule.total,
            paidAmount: schedule.paidAmount,
            remainingDue: schedule.remainingDue,
            remainingDueEur: inEuros(schedule.remainingDue, commitment.currency, rates),
            nextAmount: schedule.nextAmount,
          }
        : null,
    }
  })
  return listed.sort((a, b) => compareKeys(a.nextDueOn, b.nextDueOn) || byName(a, b))
}

/** What a list is ordered on. Money ranks in euros, never on the amount billed. */
function keyOf(c: ListedCommitment, field: CommitmentSort['field']): string | number | null {
  const figure = (amount: string | null | undefined) => (amount == null ? null : Number(amount))
  switch (field) {
    case 'label':
      return c.label
    case 'amount':
      return figure(c.amountEur)
    case 'monthly':
      return figure(c.monthlyEur)
    case 'next':
      return c.nextDueOn
    case 'remaining':
      return figure(c.progress?.remainingDueEur)
  }
}

/** A copy in the order asked for, what has no figure last whichever way it runs. */
export function sortCommitments<T extends ListedCommitment>(
  listed: readonly T[],
  sort: CommitmentSort = DEFAULT_COMMITMENT_SORT,
): T[] {
  return sortBy(listed.toSorted(byName), (c) => keyOf(c, sort.field), sort.direction)
}

/**
 * The commitments grouped by the account they hit, and inside each account by
 * what pays them: one group per card, one for what the account pays directly.
 * A card debits a single account, so no line counts twice. Pass those that run:
 * every line given is added up.
 *
 * Accounts and means rank on what they cost a month, the heaviest first: what
 * an account has to cover is the question the grouping answers, and no chosen
 * order changes it. Inside a means, subscriptions and financings stay apart,
 * each with its own total and in its own order: an open-ended cost and a plan
 * that ends are not read on the same criterion.
 */
export function groupCommitments<T extends ListedCommitment>(
  listed: readonly T[],
  order: { subscriptions?: CommitmentSort; financings?: CommitmentSort } = {},
): AccountCommitments<T>[] {
  const monthly = (lines: T[]) =>
    amountOf(
      sum(
        lines.map((c) => money(c.monthlyEur ?? '0', EUR)),
        EUR,
      ),
    )
  const heaviestFirst = <G extends { monthlyEur: string }>(groups: G[]) =>
    sortBy(groups, (g) => Number(g.monthlyEur), 'desc')
  const kind = (lines: T[], sort: CommitmentSort): CommitmentsOfKind<T> => ({
    monthlyEur: monthly(lines),
    lines: sortCommitments(lines, sort),
  })

  // Grouped in the order of the names: of two groups that cost the same, the
  // one holding the first name comes first.
  return heaviestFirst(
    [...Map.groupBy(listed.toSorted(byName), (c) => c.accountId)].map(([accountId, lines]) => ({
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
