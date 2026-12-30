import { preferences } from '@abacus/identity'
import { type CalendarDate, currentDay } from '@abacus/platform'
import { db, type Executor } from '../db/client.ts'

/**
 * The day it is for a person, in the time zone they settled: what a gesture is
 * dated on when they name no day, and what a read is made as of.
 *
 * Internal to these services, which read it once per call and hand it to
 * whatever they call: a gesture that crosses midnight stays on the day it
 * started. It is read in the transaction of the gesture, or before it when the
 * gesture first reads its exchange rates. An interface already has the day in
 * its request context.
 */
export async function currentDayOf(userId: string, tx: Executor = db()): Promise<CalendarDate> {
  const { timeZone } = await preferences(tx, userId)
  return currentDay(timeZone)
}
