import * as module from '@abacus/commitments'
import { commitmentLinksOf } from '@abacus/core/services/commitmentLinks'
import { plansOf } from '@abacus/investments'
import { refreshRates } from '@abacus/market'
import { Refusal } from '@abacus/platform'
import * as recoveries from '@abacus/recoveries'
import * as z from 'zod'
import { amountOutput, dayOutput } from '../account-output.ts'
import { defineEntry } from '../entry.ts'
import { day, id } from '../fields.ts'
import { throughLegacy } from '../legacy.ts'
import { stated } from '../stated.ts'
import {
  addPeriod,
  COMMITMENT_KINDS,
  COMMITMENT_SORTS,
  type CommitmentSortField,
  DEFAULT_COMMITMENT_SORT,
  DEFAULT_FINANCING_SORT,
  DIRECTIONS,
  JUDGMENTS,
  PERIOD_UNITS,
} from '../vocabulary.ts'

/** How many years ahead occurrences can be asked for: a weekly commitment has some fifty of them a year. */
const YEARS_AHEAD = 1

const SORT_FIELDS = Object.keys(COMMITMENT_SORTS) as CommitmentSortField[]

const sort = z.object({ field: z.enum(SORT_FIELDS), direction: z.enum(['asc', 'desc']) })

/** Of the installments of a financing, what money received covers of those paid, and what waits for those to come. */
const coverage = z.object({ covered: amountOutput, ahead: amountOutput })

/** A commitment as it stands today, with what it costs, how far it has gone, and what others pay of it. */
const commitmentRead = z.object({
  id: z.string(),
  kind: z.enum(COMMITMENT_KINDS),
  direction: z.enum(DIRECTIONS),
  label: z.string(),
  /** Who is paid, or who pays. None on an investment plan. */
  actorId: z.string().nullable(),
  /** The account it hits today. */
  accountId: z.string(),
  /** The next change of account already announced. */
  nextAccountMove: z.object({ accountId: z.string(), effectiveOn: dayOutput }).nullable(),
  cardId: z.string().nullable(),
  categoryId: z.string().nullable(),
  activityId: z.string().nullable(),
  /** Investment plan only: the account it feeds, and what it buys there. */
  targetAccountId: z.string().nullable(),
  assetId: z.string().nullable(),
  /** What one occurrence costs or brings, in the currency it bills in. On a financing, one installment. */
  amount: amountOutput,
  /** The same in euros, at the last rate stored; null while no rate of its currency ever was. */
  amountEur: amountOutput.nullable(),
  /** What it costs or brings a month, in euros: what leaves the account, whoever pays part of it back. Null like `amountEur`. */
  monthlyEur: amountOutput.nullable(),
  periodUnit: z.enum(PERIOD_UNITS),
  periodCount: z.int(),
  nextDueOn: dayOutput,
  judgment: z.enum(JUDGMENTS).nullable(),
  judgmentNote: z.string().nullable(),
  /** The day until which it cannot be cancelled. */
  engagedUntil: dayOutput.nullable(),
  cancelledOn: dayOutput.nullable(),
  /** Financing only: the day its last installment was paid, once nothing is due. */
  settledOn: dayOutput.nullable(),
  /** Financing only: how many installments it has, and what they add up to. */
  installmentsTotal: z.int().nullable(),
  totalAmount: amountOutput.nullable(),
  /** Financing only: how far its schedule has gone, in its own currency. */
  progress: z.object({ paid: z.int(), paidAmount: amountOutput, remainingDue: amountOutput }).nullable(),
  /** Who pays part of it back, in the order they were stated. */
  shares: z.array(
    z.object({
      id: z.string(),
      debtorActorId: z.string(),
      /** Of each occurrence, or of the total of a financing. */
      perOccurrence: z.boolean(),
      amount: amountOutput,
      refunded: amountOutput,
      lastRefundedOn: z.string().nullable(),
    }),
  ),
  /**
   * What the shares per occurrence are expected to bring back a month, in
   * euros. Never taken off `monthlyEur`: it has not moved yet. Null when nobody
   * owes any, or like `amountEur`.
   */
  monthlyExpectedBack: amountOutput.nullable(),
  /** Money received for it: what came in, what its occurrences drew, and what is left until it ends, on `releasedOn`. */
  reserve: z
    .object({
      received: amountOutput,
      drawn: amountOutput,
      remaining: amountOutput,
      releasedOn: z.string().nullable(),
    })
    .nullable(),
  /** Financing only: what the claims on its total and its reserve cover together, then the claims alone. In euros. */
  coverage: coverage.extend({ refunds: coverage.nullable() }).nullable(),
})
export type CommitmentRead = z.output<typeof commitmentRead>

/** Lines of one kind, in the order asked for, with what they come to a month. */
const linesOfKind = z.object({ monthly: amountOutput, lines: z.array(commitmentRead) })
const byKind = z.object({
  monthly: amountOutput,
  /** What is not a financing: the subscriptions, or the incomes. */
  subscriptions: linesOfKind,
  financings: linesOfKind,
})

/** What an account has to cover a month, or what it receives. */
const accountGroup = byKind.extend({
  accountId: z.string(),
  direction: z.enum(DIRECTIONS),
  /** The same lines split by what pays them: one of its cards, or the account itself (`cardId` null). */
  means: z.array(byKind.extend({ cardId: z.string().nullable() })),
})
export type AccountGroup = z.output<typeof accountGroup>

const pendingRead = z.object({
  commitmentId: z.string(),
  /** Financing only: the line of the schedule. Two of them may be due the same day. */
  installmentId: z.string().nullable(),
  label: z.string(),
  direction: z.enum(DIRECTIONS),
  periodUnit: z.enum(PERIOD_UNITS),
  dueOn: dayOutput,
  amount: amountOutput,
  /** The account of its own day, which a move announced since may have changed. */
  accountId: z.string(),
  /** Investment plan only: where the money goes, and what it buys there. */
  placement: z.object({ targetAccountId: z.string(), assetId: z.string().nullable() }).nullable(),
  /** Not due yet: listed so it can be confirmed early. */
  ahead: z.boolean(),
})
export type PendingRead = z.output<typeof pendingRead>

/** All in euros, and a month unless said otherwise. What has ended counts in none. */
const totals = z.object({
  /** The outgoing subscriptions and the financings: no investment plan, which is saving. */
  monthlyCost: amountOutput,
  yearlyCost: amountOutput,
  subscriptions: amountOutput,
  financings: amountOutput,
  /** What the financings still have to be paid, in all. */
  remainingDue: amountOutput,
  /** What is judged `to_cancel` or `reducible`. */
  savable: amountOutput,
  /** What others are expected to pay back, said beside the cost and never taken off it. */
  expectedBack: amountOutput,
  monthlyIncome: amountOutput,
  yearlyIncome: amountOutput,
  monthlyInvested: amountOutput,
  yearlyInvested: amountOutput,
})

const euros = (amount: string) => ({ amount, currency: 'EUR' })
const eurosOrNull = (amount: string | null) => (amount === null ? null : euros(amount))

/** What others pay of the commitments listed, each by commitment. */
interface Recovered {
  shares: ReadonlyMap<string | null, recoveries.ShareState[]>
  expected: ReturnType<typeof recoveries.expectedBack>['byId']
  net: recoveries.Net
}

/** What the other modules tie to a commitment, each by commitment. */
interface Tied {
  links: Awaited<ReturnType<typeof commitmentLinksOf>>
  plans: Awaited<ReturnType<typeof plansOf>>
}

function readOf(
  c: module.ListedCommitment,
  { shares, expected, net }: Recovered,
  { links, plans }: Tied,
): z.input<typeof commitmentRead> {
  const inItsCurrency = (amount: string) => ({ amount, currency: c.currency })
  const reserve = net.reserves.get(c.id)
  const covers = net.coverages.get(c.id)
  const covered = (part: { covered: string; ahead: string }) => ({
    covered: euros(part.covered),
    ahead: euros(part.ahead),
  })
  return {
    ...c,
    // Declared since these were read: it has none here yet.
    activityId: links.get(c.id)?.activityId ?? null,
    assetId: plans.get(c.id) ?? null,
    amount: inItsCurrency(c.amount),
    amountEur: eurosOrNull(c.amountEur),
    monthlyEur: eurosOrNull(c.monthlyEur),
    totalAmount: c.totalAmount === null ? null : inItsCurrency(c.totalAmount),
    progress: c.progress && {
      paid: c.progress.paid,
      paidAmount: inItsCurrency(c.progress.paidAmount),
      remainingDue: inItsCurrency(c.progress.remainingDue),
    },
    // A share of an occurrence is in the currency billed. One of a total is in
    // euros, which only a financing in euros takes: the same currency again.
    shares: (shares.get(c.id) ?? []).map((share) => ({
      ...share,
      amount: inItsCurrency(share.amount),
      refunded: inItsCurrency(share.refunded),
    })),
    monthlyExpectedBack: eurosOrNull(expected.get(c.id)?.monthly ?? null),
    reserve: reserve
      ? {
          received: euros(reserve.received),
          drawn: euros(reserve.drawn),
          remaining: euros(reserve.remaining),
          releasedOn: reserve.releasedOn,
        }
      : null,
    coverage: covers ? { ...covered(covers), refunds: covers.refunds && covered(covers.refunds) } : null,
  }
}

/**
 * The commitments of a person as they stand today, with what each account has
 * to cover, what they all come to, and the occurrences there is to decide on.
 *
 * - `activeOnly`, true by default, leaves out what is cancelled or paid off.
 *   What has ended is only ever in `commitments`, whatever is asked.
 * - `cardId` keeps what one card is billed, in all four parts. An id that is
 *   not the person's selects nothing, as one that does not exist.
 * - `sort` orders `commitments`: by cost a month, the heaviest first, unless
 *   told otherwise. `order` orders the lines inside `accounts`, each kind on its
 *   own: by default the subscriptions like the list, the financings by what
 *   falls next. The accounts and what pays in them keep their order, the
 *   heaviest first; those that pay come before those that receive.
 * - `until` is the day the occurrences are listed as of, today by default. The
 *   oldest first, those of the period after it included and said to be `ahead`.
 *
 * An investment plan is in `commitments`, `totals` and `pending`, but in no
 * account: it moves money the person keeps.
 *
 * The rates of the currencies these commitments bill in are brought up to date
 * first, which may ask a source over the network. When it does not answer, the
 * last ones stored stand. A currency without any leaves its amounts in euros
 * null, and adds nothing to a total.
 */
export const commitments = defineEntry({
  name: 'commitments',
  kind: 'query',
  access: 'owner',
  input: z.object({
    activeOnly: z.boolean().optional(),
    cardId: id.optional(),
    sort: sort.optional(),
    order: z.object({ subscriptions: sort.optional(), financings: sort.optional() }).optional(),
    until: day.optional(),
  }),
  output: z.object({
    commitments: z.array(commitmentRead),
    accounts: z.array(accountGroup),
    totals,
    pending: z.array(pendingRead),
  }),
  async run({ sql, context: { userId, today } }, input) {
    const { activeOnly = true, cardId, sort = DEFAULT_COMMITMENT_SORT, order = {}, until = today } = input
    if (until > addPeriod(today, 'year', YEARS_AHEAD))
      throw new Refusal('invalid_input', `Occurrences are listed ${YEARS_AHEAD} year ahead at most`)
    const selection = { on: today, activeOnly, ...stated({ cardId }) }
    await refreshRates(sql, await module.currenciesOf(sql, userId, selection), today)

    const [listed, links, plans, due] = await Promise.all([
      module.listWithProgress(sql, userId, selection),
      throughLegacy(() => commitmentLinksOf(sql, userId)),
      plansOf(sql, userId),
      module.pendingOccurrences(sql, userId, { today, until }),
    ])
    const commitmentIds = listed.map((c) => c.id)
    const [shares, net] = await Promise.all([
      recoveries.sharesOn(sql, userId, { commitmentIds }),
      recoveries.netOf(sql, userId, { commitmentIds }),
    ])
    const expected = recoveries.expectedBack(listed, shares)
    const recovered = {
      shares: Map.groupBy(shares, (share) => share.commitmentId),
      expected: expected.byId,
      net,
    }
    const reads = new Map(listed.map((c) => [c.id, readOf(c, recovered, { links, plans })]))
    const shown = (lines: readonly module.ListedCommitment[]) => lines.map((c) => reads.get(c.id)!)

    const kinds = {
      subscriptions: order.subscriptions ?? DEFAULT_COMMITMENT_SORT,
      financings: order.financings ?? DEFAULT_FINANCING_SORT,
    }
    const kindOf = ({ monthlyEur, lines }: module.CommitmentsOfKind<module.ListedCommitment>) => ({
      monthly: euros(monthlyEur),
      lines: shown(lines),
    })
    const kindsOf = (means: module.CommitmentMeans<module.ListedCommitment>) => ({
      monthly: euros(means.monthlyEur),
      subscriptions: kindOf(means.subscriptions),
      financings: kindOf(means.financings),
    })
    const grouped = (direction: module.Direction) => {
      const lines = listed.filter(
        (c) => c.direction === direction && c.kind !== 'investment_plan' && !c.cancelledOn && !c.settledOn,
      )
      // As if each account paid everything itself: its kinds, whatever pays them.
      const whole = new Map(
        module
          .groupCommitments(
            lines.map((c) => ({ ...c, cardId: null })),
            kinds,
          )
          .map(({ accountId, means }) => [accountId, means[0]!]),
      )
      return module.groupCommitments(lines, kinds).map(({ accountId, means }) => ({
        accountId,
        direction,
        ...kindsOf(whole.get(accountId)!),
        means: means.map((paid) => ({ cardId: paid.cardId, ...kindsOf(paid) })),
      }))
    }

    const sums = module.totalsOf(listed)
    return {
      commitments: shown(module.sortCommitments(listed, sort)),
      accounts: [...grouped('outgoing'), ...grouped('incoming')],
      totals: {
        monthlyCost: euros(sums.monthlyCost),
        yearlyCost: euros(sums.yearlyCost),
        subscriptions: euros(sums.subscriptions),
        financings: euros(sums.financings),
        remainingDue: euros(sums.remainingDue),
        savable: euros(sums.savable),
        expectedBack: euros(expected.monthly),
        monthlyIncome: euros(sums.monthlyIncome),
        yearlyIncome: euros(sums.yearlyIncome),
        monthlyInvested: euros(sums.monthlyInvested),
        yearlyInvested: euros(sums.yearlyInvested),
      },
      pending: due
        .filter(({ commitment }) => !cardId || commitment.cardId === cardId)
        .map(({ commitment, targetAccountId, amount, currency, ...occurrence }) => ({
          ...occurrence,
          commitmentId: commitment.id,
          label: commitment.label,
          direction: commitment.direction,
          periodUnit: commitment.periodUnit,
          amount: { amount, currency },
          placement:
            targetAccountId === null ? null : { targetAccountId, assetId: plans.get(commitment.id) ?? null },
        })),
    }
  },
})
