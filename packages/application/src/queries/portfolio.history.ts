import * as investments from '@abacus/investments'
import { refreshQuotes } from '@abacus/market'
import * as z from 'zod'
import { amountOutput, dayOutput } from '../account-output.ts'
import { defineEntry } from '../entry.ts'
import { day } from '../fields.ts'
import { stated } from '../stated.ts'
import { addPeriod } from '../vocabulary.ts'

/** How many years ahead a history goes: nothing is known of what comes after today but what is dated ahead. */
const YEARS_AHEAD = 10

/** One day of everything held, on all the investment accounts together. */
const valuationDay = z.object({
  day: dayOutput,
  /** Cash and holdings, at the last close known that day. */
  value: amountOutput,
  /** The holdings alone. What has no price counts for nothing. */
  holdings: amountOutput,
  /** What had been put in by then, less what had been taken out. */
  contributions: amountOutput,
  /** The value less the contributions: dividends and fees are in it. */
  performance: amountOutput,
})
export type ValuationDayRead = z.output<typeof valuationDay>

const valuationHistory = z.object({
  /** The days it really goes from and to. */
  from: dayOutput,
  to: dayOutput,
  /** What one milestone covers: a day on a short window, a month beyond. */
  step: z.enum(['day', 'month']),
  start: valuationDay,
  end: valuationDay,
  /** The best and the worst performance of every day, not of the milestones alone. */
  high: valuationDay,
  low: valuationDay,
  /** The last known day of each step. */
  milestones: z.array(valuationDay),
})

const euros = (amount: string) => ({ amount, currency: 'EUR' })
const dayFrom = ({ day, value, holdings, contributions, performance }: investments.ValuationDay) => ({
  day,
  value: euros(value),
  holdings: euros(holdings),
  contributions: euros(contributions),
  performance: euros(performance),
})

/**
 * How everything held moved over a window, in euros: where it started and ended, its
 * best and worst day, and milestones in between. `days` asks for each day too, for who
 * draws them; it is null otherwise.
 *
 * - The window goes from the first operation to today, unless told otherwise. It starts
 *   no sooner than that operation, and ends ten years after today at the latest: a later
 *   `to` is taken for that day.
 * - Both are null when that leaves no day, or when there is no operation: no history, as
 *   opposed to a flat one.
 *
 * The prices are brought up to date first, which may ask a source over the network.
 * When it does not answer, the last ones stored stand. `refresh: false` reads the stored
 * ones at once: for who has just read `portfolio`, which already brought them up to date.
 * Asking again would wait a second time on a source that does not answer.
 */
export const portfolioHistory = defineEntry({
  name: 'portfolio.history',
  kind: 'query',
  access: 'owner',
  input: z.object({
    from: day.optional(),
    to: day.optional(),
    days: z.boolean().optional(),
    refresh: z.boolean().optional(),
  }),
  output: z.object({ history: valuationHistory.nullable(), days: z.array(valuationDay).nullable() }),
  async run({ sql, context: { userId, today } }, { from, to = today, days = false, refresh = true }) {
    if (refresh) await refreshQuotes(sql, await investments.followedInstruments(sql, userId))
    const latest = addPeriod(today, 'year', YEARS_AHEAD)
    const window = { ...stated({ from }), to: to > latest ? latest : to }
    const moved = await investments.valuationHistory(sql, userId, window)
    if (!moved) return { history: null, days: null }
    const { start, end, high, low, milestones, ...rest } = moved.history
    return {
      history: {
        ...rest,
        start: dayFrom(start),
        end: dayFrom(end),
        high: dayFrom(high),
        low: dayFrom(low),
        milestones: milestones.map(dayFrom),
      },
      days: days ? moved.days.map(dayFrom) : null,
    }
  },
})
