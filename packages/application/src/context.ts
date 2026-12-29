import { preferences } from '@abacus/identity'
import { currentDay, db } from '@abacus/platform'
import type { Context } from './entry.ts'

/**
 * The person a request is for, with their time zone and the day it is for
 * them. Made once per request: the day is read here and nowhere after, so a
 * request that crosses midnight stays on the day it started.
 */
export async function contextFor(userId: string): Promise<Context> {
  const { timeZone } = await preferences(db(), userId)
  return { userId, timeZone, today: currentDay(timeZone) }
}
