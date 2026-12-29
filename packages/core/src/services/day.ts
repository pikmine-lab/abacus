import { preferences } from '@abacus/identity'
import { currentDay } from '@abacus/platform'
import { db, type Executor } from '../db/client.ts'

/**
 * The day it is for a person, in the time zone they settled: what a gesture is
 * dated on when they name no day, and what a read is made as of.
 *
 * Internal to these services, which read it once per call, in the transaction
 * they run in, and hand it to whatever they call: a gesture that crosses
 * midnight stays on the day it started. An interface already has the day in
 * its request context.
 */
export async function currentDayOf(userId: string, tx: Executor = db()): Promise<string> {
  const { timeZone } = await preferences(tx, userId)
  return currentDay(timeZone)
}
