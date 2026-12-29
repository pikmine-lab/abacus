/** A day of the calendar, written `YYYY-MM-DD`: no time, no zone. */
export type CalendarDate = string & { readonly __brand: 'CalendarDate' }

/** An IANA time zone, under its canonical name. */
export type TimeZone = string & { readonly __brand: 'TimeZone' }

declare const opaque: unique symbol

/** A point in time. Which day it is depends on where one stands: see `dateIn`. */
export type Instant = { readonly [opaque]: 'Instant' }

const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/
const OFFSET = /^[+-]/

/** The day, or null when the text is not one: Temporal alone also takes times and calendars. */
export function parseCalendarDate(raw: string): CalendarDate | null {
  if (!CALENDAR_DATE.test(raw)) return null
  try {
    return Temporal.PlainDate.from(raw).toString() as CalendarDate
  } catch {
    return null
  }
}

/**
 * The time zone, or null for an unknown name. An offset such as `+01:00` is
 * refused though `Intl` takes it: it does not follow the clock changes of any
 * place. It is recognised on the resolved name, `Intl` reading several spellings.
 */
export function parseTimeZone(raw: string): TimeZone | null {
  try {
    const { timeZone } = new Intl.DateTimeFormat('en', { timeZone: raw }).resolvedOptions()
    return OFFSET.test(timeZone) ? null : (timeZone as TimeZone)
  } catch {
    return null
  }
}

export function instantOf(epochMs: number): Instant {
  return Temporal.Instant.fromEpochMilliseconds(epochMs) as unknown as Instant
}

/** The milliseconds since 1970 of that instant: the way back from `instantOf`. */
export function epochMsOf(at: Instant): number {
  return (at as unknown as Temporal.Instant).epochMilliseconds
}

/** The day it is at that instant, in that time zone. */
export function dateIn(at: Instant, timeZone: TimeZone): CalendarDate {
  const instant = at as unknown as Temporal.Instant
  return instant.toZonedDateTimeISO(timeZone).toPlainDate().toString() as CalendarDate
}
