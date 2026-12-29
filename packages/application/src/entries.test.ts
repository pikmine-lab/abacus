import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { closeDb, db } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  contextFor,
  type Entry,
  entries,
  type InstrumentHit,
  type InstrumentVenue,
  instrumentVenues,
  type Preferences,
  preferences,
  Refusal,
  type RefusalCode,
  searchInstruments,
  setLanguage,
  setRankingView,
  setReading,
  setTimeZone,
} from './index.ts'
import type { Language, RankingView, Reading } from './vocabulary.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

beforeEach(async () => {
  await db()`delete from identity.user_preference`
  await db()`delete from auth_user`
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
})
after(closeDb)

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const settled = { reading: 'accrual', rankingView: 'bars', language: 'en', timeZone: 'Pacific/Auckland' }

/** An input each gesture accepts, by the name of its entry. A new gesture is added here. */
const ACCEPTED: Record<string, unknown> = {
  'preferences.reading': { reading: settled.reading },
  'preferences.ranking-view': { rankingView: settled.rankingView },
  'preferences.language': { language: settled.language },
  'preferences.time-zone': { timeZone: settled.timeZone },
}

const gestures = entries.filter(({ kind }) => kind === 'gesture')

test('every gesture is tried by the tests below', () => {
  assert.deepEqual(gestures.map(({ entryName }) => entryName).sort(), Object.keys(ACCEPTED).sort())
})

test('an entry reserved to its owner refuses a call without a person', async () => {
  for (const entry of entries.filter(({ access }) => access === 'owner'))
    await assert.rejects(
      entry(null, ACCEPTED[entry.entryName] as never),
      refusal('unauthenticated'),
      entry.entryName,
    )
})

test('no gesture of someone changes what someone else settled', async () => {
  const first = await contextFor('first')
  const second = await contextFor('second')
  const before = await preferences(first, {})

  for (const gesture of gestures) {
    await gesture(second, ACCEPTED[gesture.entryName] as never)
    assert.deepEqual(await preferences(first, {}), before, gesture.entryName)
  }

  assert.deepEqual(await preferences(second, {}), settled)
})

test('settling a preference answers with all of them, as they now are', async () => {
  const context = await contextFor('first')
  const before = await preferences(context, {})

  assert.deepEqual(await setReading(context, { reading: 'accrual' }), { ...before, reading: 'accrual' })
  assert.deepEqual(await setRankingView(context, { rankingView: 'bars' }), {
    ...before,
    reading: 'accrual',
    rankingView: 'bars',
  })
  await setLanguage(context, { language: 'en' })
  assert.equal((await setLanguage(context, { language: null })).language, null)
  assert.equal((await setTimeZone(context, { timeZone: 'europe/madrid' })).timeZone, 'Europe/Madrid')
})

test('a value outside those of a preference is refused, and nothing changes', async () => {
  const context = await contextFor('first')
  const before = await preferences(context, {})

  await assert.rejects(setReading(context, { reading: 'weekly' as Reading }), refusal('invalid_input'))
  await assert.rejects(
    setRankingView(context, { rankingView: 'pie' as RankingView }),
    refusal('invalid_input'),
  )
  await assert.rejects(setLanguage(context, { language: 'de' as Language }), refusal('invalid_input'))
  await assert.rejects(setTimeZone(context, { timeZone: 'x'.repeat(65) }), refusal('invalid_input'))
  for (const timeZone of ['Mars/Olympus', 'UTC+2', '+01:00', ''])
    await assert.rejects(setTimeZone(context, { timeZone }), refusal('invalid_time_zone'), timeZone)

  assert.deepEqual(await preferences(context, {}), before)
})

// Checked by the compiler, never run: what the web app and the MCP server call.
void [
  preferences satisfies Entry<Record<string, never>, Preferences>,
  setReading satisfies Entry<{ reading: Reading }, Preferences>,
  setRankingView satisfies Entry<{ rankingView: RankingView }, Preferences>,
  setLanguage satisfies Entry<{ language: Language | null }, Preferences>,
  setTimeZone satisfies Entry<{ timeZone: string }, Preferences>,
  searchInstruments satisfies Entry<{ query: string }, InstrumentHit[]>,
  instrumentVenues satisfies Entry<{ fund: string }, InstrumentVenue[]>,
]
