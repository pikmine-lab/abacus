import assert from 'node:assert/strict'
import { after, before, beforeEach, mock, test } from 'node:test'
import { closeDb, currentDay, db, defaultTimeZone, Refusal, type RefusalCode } from '@abacus/platform'
import * as z from 'zod'
import { type Context, defineEntry, type Entry } from './entry.ts'

const timeZone = defaultTimeZone()
const person: Context = { userId: 'user-1', timeZone, today: currentDay(timeZone) }

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

before(async () => {
  await db()`create table if not exists entry_probe (note text)`
})
beforeEach(async () => {
  await db()`truncate entry_probe`
})
after(async () => {
  await db()`drop table entry_probe`
  await closeDb()
})

const notes = async () =>
  (await db()<{ note: string }[]>`select note from entry_probe`).map(({ note }) => note)

/** A gesture that writes its note, then ends as `then` says. */
const writeThen = (then: () => unknown) =>
  defineEntry({
    name: 'write-note',
    kind: 'gesture',
    access: 'owner',
    input: z.object({ note: z.string().max(20) }),
    output: z.object({ length: z.number() }),
    async run({ sql }, { note }) {
      await sql`insert into entry_probe values (${note})`
      return then() as { length: number }
    },
  })

/** What `work` writes on stderr, one parsed line per event. */
async function logged(work: () => Promise<unknown>): Promise<unknown[]> {
  const write = mock.method(process.stderr, 'write', () => true)
  try {
    await work()
    return write.mock.calls.map(({ arguments: [line] }) => JSON.parse(String(line)))
  } finally {
    write.mock.restore()
  }
}

test('a gesture keeps what it writes and returns its result', async () => {
  assert.deepEqual(await writeThen(() => ({ length: 4 }))(person, { note: 'kept' }), { length: 4 })
  assert.deepEqual(await notes(), ['kept'])
})

test('without a person, an owner entry refuses with unauthenticated before it reads its input', async () => {
  const entry = writeThen(() => ({ length: 0 }))
  await assert.rejects(entry(null, { note: 'far too long for this entry' }), refusal('unauthenticated'))
  assert.deepEqual(await notes(), [])
})

test('an input outside the schema is refused with invalid_input, naming the field, and nothing runs', async () => {
  const entry = writeThen(() => ({ length: 0 }))
  await assert.rejects(entry(person, { note: 'far too long for this entry' }), (error: Error) => {
    assert.ok(refusal('invalid_input')(error))
    assert.match(error.message, /note/)
    return true
  })
  assert.deepEqual(await notes(), [])
})

test('a gesture that fails after a write keeps nothing, whatever it failed on', async () => {
  const refused = writeThen(() => {
    throw new Refusal('invalid_time_zone', 'no such place')
  })
  await assert.rejects(refused(person, { note: 'refused' }), refusal('invalid_time_zone'))

  await logged(async () => {
    const crashed = writeThen(() => {
      throw new Error('crash')
    })
    await assert.rejects(crashed(person, { note: 'crashed' }), /crash/)

    const malformed = writeThen(() => ({ length: 'four' }))
    await assert.rejects(malformed(person, { note: 'malformed' }), z.ZodError)
  })

  assert.deepEqual(await notes(), [])
})

test('a gesture runs in one transaction, a query in none', async () => {
  // now() is the start of the transaction: two statements only share it inside one.
  const clocks = (kind: 'gesture' | 'query') =>
    defineEntry({
      name: 'clocks',
      kind,
      access: 'public',
      input: z.object({}),
      output: z.array(z.string()),
      run: async ({ sql }) => {
        const read = async () => (await sql<{ at: string }[]>`select now()::text as at`)[0]?.at ?? ''
        return [await read(), await read()]
      },
    })
  const [first, second] = await clocks('gesture')(null, {})
  assert.equal(first, second)
  const [before, after] = await clocks('query')(null, {})
  assert.notEqual(before, after)
})

test('an unexpected error is logged by entry and person, without its message, then thrown as it was', async () => {
  const failure = new Error('duplicate label "Groceries"')
  const entry = writeThen(() => {
    throw failure
  })
  const lines = await logged(() => assert.rejects(entry(person, { note: 'x' }), (error) => error === failure))
  assert.deepEqual(lines, [{ event: 'entry_failed', userId: 'user-1', entry: 'write-note' }])
})

test('a refusal is an expected answer: it is not logged', async () => {
  const entry = writeThen(() => {
    throw new Refusal('invalid_time_zone', 'no such place')
  })
  assert.deepEqual(await logged(() => assert.rejects(entry(person, { note: 'x' }))), [])
})

test('an entry carries what describes it, and entries of any shape stand in one list', () => {
  const entry = writeThen(() => ({ length: 0 }))
  const list: readonly Entry[] = [entry]
  assert.deepEqual(
    list.map(({ entryName, kind, access }) => ({ entryName, kind, access })),
    [{ entryName: 'write-note', kind: 'gesture', access: 'owner' }],
  )
  assert.ok(entry.input.safeParse({ note: 'x' }).success)
  assert.ok(entry.output.safeParse({ length: 1 }).success)
})

// Checked by the compiler, never run.
void (() => {
  const schemas = { input: z.object({}), output: z.object({ day: z.string() }) }
  // @ts-expect-error an entry says who may call it
  defineEntry({ name: 'no-access', kind: 'query', ...schemas, run: async () => ({ day: '' }) })
  defineEntry({
    name: 'owner',
    kind: 'query',
    access: 'owner',
    ...schemas,
    run: async ({ context }) => ({ day: context.today }),
  })
  defineEntry({
    name: 'public',
    kind: 'query',
    access: 'public',
    ...schemas,
    // @ts-expect-error a public entry may run without a person
    run: async ({ context }) => ({ day: context.today }),
  })
})
