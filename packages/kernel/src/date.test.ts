import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  type CalendarDate,
  dateIn,
  epochMsOf,
  type Instant,
  instantOf,
  parseCalendarDate,
  parseTimeZone,
  type TimeZone,
} from './date.ts'

function zone(name: string): TimeZone {
  const parsed = parseTimeZone(name)
  assert.ok(parsed, name)
  return parsed
}

const at = (iso: string) => instantOf(Date.parse(iso))

test('one instant falls on two calendar days, each side of the world', () => {
  const instant = at('2026-10-31T23:30:00Z')
  assert.equal(dateIn(instant, zone('Pacific/Auckland')), '2026-11-01')
  assert.equal(dateIn(instant, zone('America/New_York')), '2026-10-31')
})

test('an instant gives back the milliseconds it was made from', () => {
  for (const ms of [0, -1, 1_787_326_512_345]) assert.equal(epochMsOf(instantOf(ms)), ms)
})

test('the day follows the clock change of the time zone', () => {
  // Paris leaves UTC+2 for UTC+1 on 25 October 2026: the same UTC hour is no longer the next day.
  const paris = zone('Europe/Paris')
  assert.equal(dateIn(at('2026-10-24T22:30:00Z'), paris), '2026-10-25')
  assert.equal(dateIn(at('2026-10-25T22:30:00Z'), paris), '2026-10-25')
  assert.equal(dateIn(at('2026-10-25T23:00:00Z'), paris), '2026-10-26')
})

test('a calendar date is a real day written YYYY-MM-DD, and nothing else', () => {
  for (const day of ['2026-12-29', '2028-02-29', '0099-01-01']) assert.equal(parseCalendarDate(day), day)
  for (const raw of [
    '',
    '2026-02-29',
    '2026-13-01',
    '2026-1-1',
    '20261229',
    '2026-12-29T00:00:00',
    '2026-12-29[u-ca=hebrew]',
    '+002026-12-29',
    ' 2026-12-29',
    '29/12/2026',
  ])
    assert.equal(parseCalendarDate(raw), null, raw)
})

test('a time zone is kept under its canonical name', () => {
  for (const [raw, name] of [
    ['Europe/Madrid', 'Europe/Madrid'],
    ['europe/madrid', 'Europe/Madrid'],
    ['UTC', 'UTC'],
    ['utc', 'UTC'],
    ['US/Pacific', 'America/Los_Angeles'],
  ] as const)
    assert.equal(parseTimeZone(raw), name)
})

test('an unknown name, an empty one and an offset are not time zones', () => {
  // The last three are offsets Intl accepts, one of them written with a minus sign (U+2212).
  for (const raw of ['Mars/Olympus', 'UTC+2', '', ' Europe/Paris', '+01:00', '-0100', '\u221201:00'])
    assert.equal(parseTimeZone(raw), null, raw)
})

// Checked by the compiler, never run: a day, a time zone and an instant do not mix with bare values.
void ((instant: Instant, day: CalendarDate) => [
  // @ts-expect-error a string is not a time zone until parsed
  dateIn(instant, 'Europe/Paris'),
  // @ts-expect-error a day is not a time zone
  dateIn(instant, day),
  // @ts-expect-error a timestamp is not an instant
  dateIn(0, zone('UTC')),
])
