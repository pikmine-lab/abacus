/**
 * The one place the web app reads the time, only to choose what it shows. What
 * is dated, or compared with a declared day, takes the day of the person from
 * the context of the request (`request-context.ts`).
 */

/** Whether a deadline in seconds since the epoch has passed. A missing or unreadable one has. */
export function hasExpired(deadline: number): boolean {
  return !(deadline * 1000 > Date.now())
}
