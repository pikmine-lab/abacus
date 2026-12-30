import { amountOf, currency, money, type PeriodUnit, proportion, sum } from '@abacus/kernel'
import type { ListedCommitment } from './listing.ts'

/**
 * What the commitments cost, or bring in, a month and a year. Each one is
 * rounded once, to the cent, the half away from zero, and a total adds amounts
 * already rounded: the lines of a list add up to the figure above them.
 */

const EUR = currency('EUR')

/**
 * What one period of a commitment costs a month, in the currency of the amount:
 * over n months, a month is 1/n, a year 1/(12 n), a week 52/(12 n).
 */
export function monthlyEquivalent(amount: string, code: string, unit: PeriodUnit, count: number): string {
  const [times, over] = unit === 'week' ? [52, 12 * count] : unit === 'year' ? [1, 12 * count] : [1, count]
  return amountOf(proportion(money(amount, currency(code)), times, over))
}

/** In euros, and a month unless said otherwise. */
export interface Totals {
  /** What leaves the accounts: the running subscriptions and financings, no scheduled placement. */
  monthlyCost: string
  /** Twelve times the month, as are the other two yearly figures. */
  yearlyCost: string
  /** The part of the cost the subscriptions make, and the part the financings make. */
  subscriptions: string
  financings: string
  /** What the running financings still have to be paid, in all and not a month. */
  remainingDue: string
  /** The part of the cost judged `to_cancel` or `reducible`. */
  savable: string
  monthlyIncome: string
  yearlyIncome: string
  /** What the scheduled placements move: saving, which no cost counts. */
  monthlyInvested: string
  yearlyInvested: string
}

/**
 * The totals of a list. What is cancelled or paid off counts in none of them,
 * whether the list holds it or not, and what has no rate stored for its
 * currency adds nothing rather than a guess.
 */
export function totalsOf(listed: readonly ListedCommitment[]): Totals {
  const running = listed.filter((c) => !c.cancelledOn && !c.settledOn)
  const placed = running.filter((c) => c.kind === 'investment_plan')
  const incoming = running.filter((c) => c.direction === 'incoming')
  const costs = running.filter((c) => c.direction === 'outgoing' && c.kind !== 'investment_plan')
  const financings = costs.filter((c) => c.kind === 'financing')
  const subscriptions = costs.filter((c) => c.kind === 'subscription')

  const total = (amounts: (string | null | undefined)[]) =>
    sum(
      amounts.map((amount) => money(amount ?? '0', EUR)),
      EUR,
    )
  const monthly = (lines: readonly ListedCommitment[]) => total(lines.map((c) => c.monthlyEur))
  const yearly = (lines: readonly ListedCommitment[]) => amountOf(proportion(monthly(lines), 12, 1))

  return {
    monthlyCost: amountOf(monthly(costs)),
    yearlyCost: yearly(costs),
    subscriptions: amountOf(monthly(subscriptions)),
    financings: amountOf(monthly(financings)),
    remainingDue: amountOf(total(financings.map((c) => c.progress?.remainingDueEur))),
    savable: amountOf(
      monthly(subscriptions.filter((c) => c.judgment === 'to_cancel' || c.judgment === 'reducible')),
    ),
    monthlyIncome: amountOf(monthly(incoming)),
    yearlyIncome: yearly(incoming),
    monthlyInvested: amountOf(monthly(placed)),
    yearlyInvested: yearly(placed),
  }
}
