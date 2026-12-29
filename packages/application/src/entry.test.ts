import assert from 'node:assert/strict'
import { after, before, beforeEach, mock, type TestContext, test } from 'node:test'
import { DomainError } from '@abacus/core/domain/errors'
import { closeDb, currentDay, db, defaultTimeZone, Refusal, type RefusalCode } from '@abacus/platform'
import * as z from 'zod'
import { type Context, defineEntry, defineGestureAtRates, type Entry } from './entry.ts'
import { amount, day, month } from './fields.ts'
import { throughLegacy } from './legacy.ts'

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

test('a field that has a code of its own is refused with it, the first field at fault deciding', async () => {
  const fields = {
    access: 'owner',
    input: z.object({ on: day, amount, month: month.nullish(), lines: z.array(z.object({ amount })) }),
    output: z.object({}),
    run: async () => ({}),
  } as const
  const good = { on: '2026-12-29', amount: '1', lines: [] }
  for (const entry of [
    defineEntry({ name: 'fields', kind: 'gesture', ...fields }),
    defineGestureAtRates({ name: 'fields', needs: async () => [], ...fields }),
  ])
    for (const [input, code] of [
      [{ ...good, month: '2026-13' }, 'bad_month'],
      [{ ...good, amount: '0' }, 'bad_amount'],
      [{ ...good, lines: [{ amount: '1' }, { amount: '-1' }] }, 'bad_amount'],
      [{ ...good, amount: 'abc' }, 'invalid_input'],
      // Two at fault, given in the other order: the schema decides, not the caller.
      [{ lines: [], month: '2026-13', amount: '0', on: '2026-12-29' }, 'bad_amount'],
      [{ ...good, on: '2026-02-31', amount: '0' }, 'invalid_input'],
      [{ ...good, amount: undefined as unknown as string, month: '2026-13' }, 'invalid_input'],
    ] as const)
      await assert.rejects(
        entry(person, { ...input, lines: [...input.lines] }),
        refusal(code),
        JSON.stringify(input),
      )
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

type AtRates = Parameters<typeof defineGestureAtRates<typeof converted.input, typeof converted.output>>[0]

const converted = {
  input: z.object({ note: z.string().max(20), currency: z.string().max(10) }),
  output: z.object({ rate: z.string() }),
}

/** A gesture that writes its note, then converts at the rate of today. */
const writeAtRate = (parts: Partial<AtRates> = {}) =>
  defineGestureAtRates({
    name: 'write-at-rate',
    access: 'owner',
    ...converted,
    needs: async ({ context }, { currency }) => [{ currency, on: context.today }],
    async run({ sql, context, rates }, { note, currency }) {
      await sql`insert into entry_probe values (${note})`
      return { rate: rates(currency, context.today).value }
    },
    ...parts,
  })

/** Drops the stored rates, so that the next gesture asks the source, and counts the transactions open then. */
async function watchSource(t: TestContext): Promise<number[]> {
  await db()`delete from market.instrument where kind = 'currency'`
  const open: number[] = []
  const { fetch } = globalThis
  t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
    const [row] = await db()<{ open: number }[]>`
      select count(*)::int as open from pg_stat_activity
      where datname = current_database() and state like 'idle in transaction%'
    `
    open.push(row?.open ?? -1)
    return fetch(...args)
  })
  return open
}

test('a gesture at rates reads them with no transaction open, then writes and converts in one', async (t) => {
  const open = await watchSource(t)
  const gesture = writeAtRate({
    async run({ sql, context, rates }, { currency }) {
      // now() is the start of the transaction: two statements only share it inside one.
      for (let i = 0; i < 2; i++) await sql`insert into entry_probe values (now()::text)`
      return { rate: rates(currency, context.today).value }
    },
  })
  const { rate } = await gesture(person, { note: '', currency: 'USD' })
  assert.equal(Number(rate), 0.86)
  assert.deepEqual(open, [0])
  const [first, second] = await notes()
  assert.ok(first)
  assert.equal(first, second)
})

test('a gesture at rates checks the person, then the input, before it reads any rate', async () => {
  const read: string[] = []
  const gesture = writeAtRate({
    needs: async () => {
      read.push('needs')
      return []
    },
  })
  const tooLong = { note: 'far too long for this entry', currency: 'USD' }
  await assert.rejects(gesture(null, tooLong), refusal('unauthenticated'))
  await assert.rejects(gesture(person, tooLong), refusal('invalid_input'))
  assert.deepEqual(read, [])
})

test('a gesture starts again when it asks for a rate nobody read, and keeps one write', async (t) => {
  // The second one calls the old code through its translation, which must not hide why it stopped.
  for (const through of [<T>(work: () => Promise<T>) => work(), throughLegacy]) {
    await db()`truncate entry_probe`
    const open = await watchSource(t)
    let runs = 0
    const gesture = writeAtRate({
      needs: async () => [],
      async run({ sql, context, rates }, { note, currency }) {
        runs += 1
        await sql`insert into entry_probe values (${note})`
        return through(async () => ({ rate: rates(currency, context.today).value }))
      },
    })
    assert.equal(Number((await gesture(person, { note: 'once', currency: 'USD' })).rate), 0.86)
    assert.equal(runs, 2)
    assert.deepEqual(open, [0])
    assert.deepEqual(await notes(), ['once'])
    t.mock.restoreAll()
  }
})

test('a refusal of the old code at the end of a gesture cancels what was written before it', async () => {
  const lines = await logged(() =>
    // Core refuses this currency, once the note is written.
    assert.rejects(writeAtRate()(person, { note: 'lost', currency: 'dollars' }), refusal('bad_currency')),
  )
  assert.deepEqual(await notes(), [])
  // It is an expected answer.
  assert.deepEqual(lines, [])
})

test('a gesture at rates that fails keeps nothing, and logs what is not a refusal', async () => {
  const input = { note: 'lost', currency: 'USD' }
  const failing = (error: Error) =>
    writeAtRate({
      async run({ sql }, { note }) {
        await sql`insert into entry_probe values (${note})`
        throw error
      },
    })
  const event = { event: 'entry_failed', userId: 'user-1', entry: 'write-at-rate' }
  // A code the register does not have reaches no interface: it is a bug of the entry.
  for (const error of [new Error('crash'), new DomainError('not_registered', 'its own message')])
    assert.deepEqual(
      await logged(() => assert.rejects(failing(error)(person, input), (thrown) => thrown === error)),
      [event],
    )

  const malformed = writeAtRate({ run: async () => ({ rate: 1 }) as unknown as { rate: string } })
  assert.deepEqual(await logged(() => assert.rejects(malformed(person, input), z.ZodError)), [event])
  assert.deepEqual(await notes(), [])
})

test('a gesture at rates carries what describes it', () => {
  const { entryName, kind, access } = writeAtRate()
  assert.deepEqual(
    { entryName, kind, access },
    { entryName: 'write-at-rate', kind: 'gesture', access: 'owner' },
  )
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
