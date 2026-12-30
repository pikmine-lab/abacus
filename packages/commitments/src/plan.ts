import {
  addPeriod,
  amountOf,
  type CalendarDate,
  currency as currencyOf,
  decimalText,
  money,
  type PeriodUnit,
  round,
  split,
  sum,
} from '@abacus/kernel'

/*
 * What a payment plan comes to, before the database holds it. The form that
 * writes one calls these in the browser, and the module when the person gave no
 * line: both show the same schedule.
 */

/** Every line is kept to the cent, whatever the currency of its plan writes. */
const CENTS = currencyOf('EUR')

/**
 * The default plan: equal installments one period apart, the rounding difference
 * carried by the last one so the schedule always sums to the total exactly
 * (1 000 € in 3 is 333,33 + 333,33 + 333,34, never 999,99).
 *
 * Throws a RangeError when an installment would fall after the year 9999.
 */
export function defaultSchedule(input: {
  /** A plain decimal text, such as `1000.50`. */
  totalAmount: string
  installmentsTotal: number
  firstDueOn: CalendarDate
  periodUnit?: PeriodUnit
  periodCount?: number
}): { dueOn: CalendarDate; amount: string }[] {
  const { totalAmount, installmentsTotal, firstDueOn, periodUnit = 'month', periodCount = 1 } = input
  let dueOn = firstDueOn
  return split(round(money(totalAmount, CENTS)), installmentsTotal).map((amount, index) => {
    if (index > 0) dueOn = addPeriod(dueOn, periodUnit, periodCount)
    return { dueOn, amount: amountOf(amount) }
  })
}

/** The total of a schedule being typed, and what is left to pay of it. A line that cannot be read counts for nothing. */
export function scheduleTotals(
  lines: readonly { amount: string; paid: boolean }[],
  currency: string,
): { total: string; remaining: string } {
  const totalOf = (counted: typeof lines) => {
    const cents = counted.map(({ amount }) => round(money(readable(amount), CENTS)))
    return amountOf(money(amountOf(sum(cents, CENTS)), currencyOf(currency)))
  }
  return { total: totalOf(lines), remaining: totalOf(lines.filter(({ paid }) => !paid)) }
}

/** What a field holds while it is typed, as a decimal text: zero until it is a number. */
function readable(typed: string): string {
  const value = Number(typed)
  return Number.isFinite(value) ? decimalText(value) : '0'
}
