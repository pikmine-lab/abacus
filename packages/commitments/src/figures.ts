import { amountOf, currency, money, type PeriodUnit, proportion } from '@abacus/kernel'

/**
 * What one period of a commitment costs a month, in the currency of the amount:
 * over n months, a month is 1/n, a year 1/(12 n), a week 52/(12 n).
 */
export function monthlyEquivalent(amount: string, code: string, unit: PeriodUnit, count: number): string {
  const [times, over] = unit === 'week' ? [52, 12 * count] : unit === 'year' ? [1, 12 * count] : [1, count]
  return amountOf(proportion(money(amount, currency(code)), times, over))
}
