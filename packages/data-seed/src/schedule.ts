import { addPeriod } from '@abacus/core/domain/period'
import type { PeriodUnit } from '@abacus/core/domain/types'
import { confirmNextOccurrence } from '@abacus/core/services/commitments'
import { addDays } from './calendar.ts'

type Overrides = NonNullable<Parameters<typeof confirmNextOccurrence>[2]>

/**
 * A payment plan that is not equal payments on the same day: four amounts, four
 * days of the month. The first is past, the three others still to come.
 */
export function unevenPlan(today: string): { dueOn: string; amount: number }[] {
  return [
    { dueOn: addDays(today, -24), amount: 620 },
    { dueOn: addDays(today, 9), amount: 410 },
    { dueOn: addDays(today, 47), amount: 380 },
    { dueOn: addDays(today, 71), amount: 190 },
  ]
}

/** The due dates of a schedule from its first one, up to a day included. */
export function dueDates(firstDueOn: string, unit: PeriodUnit, count: number, until: string): string[] {
  const dates: string[] = []
  for (let due = firstDueOn; due <= until; due = addPeriod(due, unit, count)) dates.push(due)
  return dates
}

/**
 * Confirms a commitment's occurrences one by one, oldest first, as a person
 * catching up on them would: each one through the service, so the movement,
 * the advance of the schedule and any price change land exactly as they would
 * from a screen.
 */
export async function confirmEach(
  userId: string,
  commitmentId: string,
  dues: string[],
  overrides: (dueOn: string, index: number) => Overrides = () => ({}),
): Promise<void> {
  for (const [index, dueOn] of dues.entries())
    await confirmNextOccurrence(userId, commitmentId, overrides(dueOn, index))
}
