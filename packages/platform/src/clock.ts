import {
  type CalendarDate,
  dateIn,
  type Instant,
  instantOf,
  parseTimeZone,
  type TimeZone,
} from '@abacus/kernel'

/**
 * The one place that reads the time. Through `Date.now()` and never
 * `Temporal.Now`: a test shifts the first, and the second would keep reading
 * the real day.
 */
export const clock = {
  now(): Instant {
    return instantOf(Date.now())
  },
}

/** The day it is in that time zone, now or at an instant already read. */
export function currentDay(timeZone: TimeZone, at: Instant = clock.now()): CalendarDate {
  return dateIn(at, timeZone)
}

/**
 * The time zone of whoever has not chosen one: DEFAULT_TIME_ZONE, else the
 * process's own. A DEFAULT_TIME_ZONE that is no time zone stops here, rather
 * than silently dating what people declare in another one.
 */
export function defaultTimeZone(): TimeZone {
  const configured = process.env.DEFAULT_TIME_ZONE
  if (configured) {
    const timeZone = parseTimeZone(configured)
    if (!timeZone) throw new Error(`DEFAULT_TIME_ZONE is not a time zone: ${configured}`)
    return timeZone
  }
  // A system whose zone is unset or unknown keeps its dates in UTC.
  return parseTimeZone(new Intl.DateTimeFormat().resolvedOptions().timeZone) ?? ('UTC' as TimeZone)
}
