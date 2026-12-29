import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import { instantOf, parseTimeZone, type TimeZone } from '@abacus/kernel'
import { clock, currentDay, defaultTimeZone } from './clock.ts'

const NOW = Date.parse('2026-10-31T23:30:00Z')
const AUCKLAND = parseTimeZone('Pacific/Auckland') as TimeZone
const NEW_YORK = parseTimeZone('America/New_York') as TimeZone

const { DEFAULT_TIME_ZONE, TZ } = process.env

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

beforeEach(() => mock.timers.enable({ apis: ['Date'], now: NOW }))

afterEach(() => {
  mock.timers.reset()
  setEnv('DEFAULT_TIME_ZONE', DEFAULT_TIME_ZONE)
  setEnv('TZ', TZ)
})

test('the current day is the one of the time zone, late on 31 October in UTC', () => {
  assert.equal(currentDay(AUCKLAND), '2026-11-01')
  assert.equal(currentDay(NEW_YORK), '2026-10-31')
})

test('the current day can be read at an instant already taken, which the clock moving on does not change', () => {
  const at = clock.now()
  mock.timers.tick(24 * 60 * 60 * 1000)
  assert.equal(currentDay(NEW_YORK, at), '2026-10-31')
  assert.equal(currentDay(NEW_YORK), '2026-11-01')
  assert.equal(currentDay(AUCKLAND, instantOf(0)), '1970-01-01')
})

test('the default time zone is the one DEFAULT_TIME_ZONE names', () => {
  setEnv('TZ', 'America/New_York')
  setEnv('DEFAULT_TIME_ZONE', 'europe/madrid')
  assert.equal(defaultTimeZone(), 'Europe/Madrid')
})

test('without DEFAULT_TIME_ZONE, or with an empty one, it is the time zone of the process', () => {
  setEnv('TZ', 'America/New_York')
  for (const absent of [undefined, '']) {
    setEnv('DEFAULT_TIME_ZONE', absent)
    assert.equal(defaultTimeZone(), 'America/New_York')
  }
})

test('a system without a known time zone counts its days in UTC, as its dates do', () => {
  setEnv('DEFAULT_TIME_ZONE', undefined)
  for (const unknown of ['', 'Foo/Bar']) {
    setEnv('TZ', unknown)
    assert.equal(defaultTimeZone(), 'UTC', unknown)
  }
})

test('a DEFAULT_TIME_ZONE that is not a time zone is an error naming it, never another zone', () => {
  setEnv('DEFAULT_TIME_ZONE', 'Mars/Olympus')
  assert.throws(() => defaultTimeZone(), /DEFAULT_TIME_ZONE.*Mars\/Olympus/)
})
