import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { DomainError } from '@abacus/core/domain/errors'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import * as z from 'zod'
import { accountTrials } from './entries/accounts.trials.ts'
import { actorTrials } from './entries/actors.trials.ts'
import { movementTrials } from './entries/movements.trials.ts'
import type { Owned, Trials } from './entries/trials.ts'
import {
  accountEntries,
  actorEntries,
  contextFor,
  defineEntry,
  type Entry,
  entries,
  type InstrumentHit,
  type InstrumentVenue,
  instrumentVenues,
  movementEntries,
  type Preferences,
  preferences,
  REFUSAL_CODES,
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

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

async function twoPeople(): Promise<void> {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
}

beforeEach(twoPeople)
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const settled = { reading: 'accrual', rankingView: 'bars', language: 'en', timeZone: 'Pacific/Auckland' }

/**
 * An input each gesture on the preferences accepts, by the name of its entry. A
 * gesture of the ledger has its own beside its entries, in entries/*.trials.ts.
 */
const ACCEPTED: Record<string, unknown> = {
  'preferences.reading': { reading: settled.reading },
  'preferences.ranking-view': { rankingView: settled.rankingView },
  'preferences.language': { language: settled.language },
  'preferences.time-zone': { timeZone: settled.timeZone },
}

const ledgerEntries = [...accountEntries, ...movementEntries, ...actorEntries]
const gestures = entries.filter((entry) => entry.kind === 'gesture' && !ledgerEntries.includes(entry))

test('every gesture, and every query of the ledger, is tried by the tests below', () => {
  const names = (listed: readonly Entry[]) => listed.map(({ entryName }) => entryName).sort()
  assert.deepEqual(names(gestures), Object.keys(ACCEPTED).sort())
  assert.deepEqual(names(accountEntries), Object.keys(accountTrials).sort())
  assert.deepEqual(names(movementEntries), Object.keys(movementTrials).sort())
  assert.deepEqual(names(actorEntries), Object.keys(actorTrials).sort())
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

/** Everything the ledger keeps for the first person, one text per row. */
async function kept(): Promise<string[]> {
  const rows = await db()<{ row: string }[]>`
    select a::text as row from ledger.account a where user_id = 'first'
    union all select c::text from ledger.actor c where user_id = 'first'
    union all select l::text from ledger.actor_alias l where user_id = 'first'
    union all select g::text from ledger.category g where user_id = 'first'
    union all select d::text from ledger.card d where user_id = 'first'
    union all
      select s::text from ledger.card_statement s
      join ledger.card d on d.id = s.card_id where d.user_id = 'first'
    union all select m::text from ledger.movement m where user_id = 'first'
    union all select b::text from ledger.balance_check b where user_id = 'first'
    union all select e::text from ledger.cash_entry e where user_id = 'first'
    order by 1
  `
  return rows.map(({ row }) => row)
}

/** Gives the first person what the trials name. */
async function firstLedger(): Promise<Owned> {
  const [owned] = await db()<[Owned]>`
    with accounts as (
      insert into ledger.account (user_id, name, behavior)
      values ('first', 'Joint', 'payment'), ('first', 'Broker', 'investment') returning id, behavior
    ),
    actors as (
      insert into ledger.actor (user_id, name) values ('first', 'Bakery'), ('first', 'Butcher') returning id, name
    ),
    categories as (
      insert into ledger.category (user_id, name) values ('first', 'Food') returning id
    ),
    cards as (
      insert into ledger.card (user_id, name, account_id, expiry_month, debit_mode,
                               statement_day, statement_shift, debit_day, debit_shift)
      select 'first', 'Blue', id, '2099-01-01', 'deferred', 25, 'none', 4, 'none'
      from accounts where behavior = 'payment' returning id
    ),
    statements as (
      insert into ledger.card_statement (card_id, cut_off_on, due_on)
      select id, '2026-01-25', '2026-02-04' from cards returning id
    ),
    movements as (
      insert into ledger.movement (user_id, happened_on, amount, source_account_id, target_actor_id, category_id)
      select 'first', '2026-01-10', 12, a.id, b.id, c.id from accounts a, actors b, categories c
      where a.behavior = 'payment' and b.name = 'Bakery' returning id
    ),
    checks as (
      insert into ledger.balance_check (user_id, account_id, checked_on, declared_balance, computed_balance)
      select 'first', id, '2026-01-31', 100, -12 from accounts where behavior = 'payment' returning id
    )
    select (select id from accounts where behavior = 'payment') as account,
           (select id from accounts where behavior = 'investment') as investment,
           (select id from actors where name = 'Bakery') as actor,
           (select id from actors where name = 'Butcher') as other_actor,
           (select id from categories) as category,
           (select id from cards) as card,
           (select id from statements) as statement,
           (select id from movements) as movement,
           (select id from checks) as check
  `
  return owned
}

/** What goes wrong when someone else gives an entry the input its trial says its owner can give. */
async function leaksOf(entry: Entry, trial: Trials[string]): Promise<string[]> {
  await twoPeople()
  const owned = await firstLedger()
  const input = trial(owned)
  const names = (value: unknown) => Object.values(owned).some((id) => JSON.stringify(value)?.includes(id))
  const answerTo = async (userId: string) => {
    try {
      return { result: await entry(await contextFor(userId), input as never) }
    } catch (error) {
      if (error instanceof Refusal) return { code: error.code }
      throw error
    }
  }

  const before = await kept()
  const { code, result } = await answerTo('second')
  const problems = [
    names(input) && !code?.endsWith('_not_found') && `answers someone else: ${code ?? 'accepted'}`,
    !names(input) && code && `refuses what it should accept: ${code}`,
    names(result) && 'shows what is not theirs',
    JSON.stringify(await kept()) !== JSON.stringify(before) && 'changes what is not theirs',
  ]
  const { code: refused } = await answerTo('first')
  return [...problems, refused && `refuses its owner: ${refused}`].flatMap((problem) =>
    problem ? [`${entry.entryName} ${problem}`] : [],
  )
}

test('no entry of the ledger shows or changes what belongs to someone else', async () => {
  const trials = { ...accountTrials, ...movementTrials, ...actorTrials }
  for (const entry of ledgerEntries)
    assert.deepEqual(await leaksOf(entry, trials[entry.entryName] ?? assert.fail(entry.entryName)), [])
})

test('an entry that forgets whose data it is does not pass that test', async () => {
  const anything = {
    access: 'owner',
    input: z.object({ id: z.uuid().max(36) }),
    output: z.unknown(),
  } as const
  const careless = defineEntry({
    ...anything,
    name: 'careless.rename',
    kind: 'gesture',
    run: async ({ sql }, { id }) => void (await sql`update ledger.actor set name = 'Taken' where id = ${id}`),
  })
  const indiscreet = defineEntry({
    ...anything,
    name: 'indiscreet.accounts',
    kind: 'query',
    input: z.object({}),
    run: ({ sql }) => sql`select id from ledger.account`,
  })
  const deaf = defineEntry({
    ...anything,
    name: 'deaf.rename',
    kind: 'gesture',
    run: async () => {
      throw new Refusal('actor_not_found', 'Whoever asks')
    },
  })

  assert.deepEqual(await leaksOf(careless, ({ actor }) => ({ id: actor })), [
    'careless.rename answers someone else: accepted',
    'careless.rename changes what is not theirs',
  ])
  assert.deepEqual(await leaksOf(indiscreet, () => ({})), ['indiscreet.accounts shows what is not theirs'])
  assert.deepEqual(await leaksOf(deaf, ({ actor }) => ({ id: actor })), [
    'deaf.rename refuses its owner: actor_not_found',
  ])
})

/** What a field may be handed by mistake; an id of something else is one too. */
const MISTAKES: readonly unknown[] = [
  ...[null, -1, 1e21, [], {}],
  ...['', ' ', 'x', 'x'.repeat(5000), '\0', '-1', '0.001', '12345678901234'],
  ...['0001-01-01', '2026-02-31', '9999-12-31', '00000000-0000-4000-8000-000000000000'],
]

/** What stops an entry with anything but a code of the register, whatever its owner puts in a field. */
async function uncodedRefusals(entry: Entry, trial: Trials[string]): Promise<string[]> {
  const uncoded: string[] = []
  for (const field of Object.keys((entry.input as z.ZodObject).shape)) {
    // Started again for each field: a mistake that is accepted changes what the next one meets.
    await twoPeople()
    const owned = await firstLedger()
    const first = await contextFor('first')
    const input = trial(owned) as Record<string, unknown>
    const ids = Object.values(owned)
    const mistakes = [...MISTAKES, ...(typeof input[field] === 'object' ? ids.map((id) => ({ id })) : ids)]
    for (const mistake of mistakes)
      try {
        await entry(first, { ...input, [field]: mistake } as never)
      } catch (error) {
        if (!(error instanceof Refusal && REFUSAL_CODES.includes(error.code)))
          uncoded.push(`${entry.entryName} ${field} ${JSON.stringify(mistake)}: ${(error as Error).name}`)
      }
  }
  return uncoded
}

// Every code of the register has its text: refusals.test.ts says so for the AI
// clients, errors.test.ts for the web, in French and in English.
test('whatever a field holds, an entry of the ledger refuses with a code of the register', async () => {
  const trials = { ...accountTrials, ...movementTrials, ...actorTrials }
  for (const entry of ledgerEntries)
    assert.deepEqual(
      await uncodedRefusals(entry, trials[entry.entryName] ?? assert.fail(entry.entryName)),
      [],
    )
})

test('an entry that lets another error out does not pass that test', async () => {
  const unchecked = defineEntry({
    name: 'unchecked.rename',
    kind: 'gesture',
    access: 'owner',
    input: z.object({ name: z.string().max(10) }),
    output: z.unknown(),
    run: async ({ sql }, { name }) => {
      if (name === 'x') throw new DomainError('not_registered', 'why')
      await sql`update ledger.actor set name = ${name} where name = 'Bakery'`
    },
  })
  assert.deepEqual(await uncodedRefusals(unchecked, () => ({ name: 'Baker' })), [
    'unchecked.rename name "x": DomainError',
    'unchecked.rename name "\\u0000": PostgresError',
  ])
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
