import type { Entry } from '../entry.ts'
import { reviseSchedule } from '../gestures/financing.revise-schedule.ts'
import { confirmOccurrence } from '../gestures/occurrence.confirm.ts'
import { skipOccurrence } from '../gestures/occurrence.skip.ts'

export { confirmOccurrence, reviseSchedule, skipOccurrence }

/**
 * The gestures on the occurrences and the schedule of a commitment. Each is exported from here,
 * which puts it within reach of the interfaces, and listed below, which puts it
 * under the checks that go through every entry.
 */
export const occurrenceEntries: readonly Entry[] = [confirmOccurrence, skipOccurrence, reviseSchedule]
