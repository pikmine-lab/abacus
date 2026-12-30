import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { assertSameQueryCount } from './query-count.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('first', 'first', 'first@test.local', true)
  `
})
after(async () => {
  await empty()
  await closeDb()
})

const addActors = async (from: number, to: number) => {
  await db()`
    insert into ledger.actor (user_id, name)
    select 'first', 'Actor ' || n from generate_series(${from}::int, ${to}::int) n
  `
}
const actors = () => db()<{ id: string }[]>`select id from ledger.actor order by id`
const aliases = (id: string) => db()`select alias from ledger.actor_alias where actor_id = ${id}`

test('a read that sends the same queries however many rows there are passes', async () => {
  let reads = 0
  await assertSameQueryCount(async () => {
    reads++
    const ids = (await actors()).map(({ id }) => id)
    return [ids, await db()`select alias from ledger.actor_alias where actor_id = any(${ids}::uuid[])`]
  }, addActors)
  assert.equal(reads, 2)
  assert.equal((await actors()).length, 100)
})

test('a read that sends one query per row is refused, one after the other or all at once', async () => {
  const expected = (few: number, many: number) => (error: Error) => {
    assert.match(error.message, new RegExp(`^query_count_grows: ${few} queries on 3 rows, ${many} on 30`))
    assert.match(
      error.message,
      /3 then 30 times: select alias from ledger\.actor_alias where actor_id = \$1$/,
    )
    return true
  }
  await assert.rejects(
    assertSameQueryCount(
      async () => {
        const read = []
        for (const { id } of await actors()) read.push([id, await aliases(id)])
        return read
      },
      addActors,
      3,
    ),
    expected(4, 31),
  )
  await db()`delete from ledger.actor`
  await assert.rejects(
    assertSameQueryCount(
      async () => Promise.all((await actors()).map(async ({ id }) => [id, await aliases(id)])),
      addActors,
      3,
    ),
    expected(4, 31),
  )
})

test('a read that sends fewer queries on more rows is refused too: the number depends on the rows', async () => {
  await assert.rejects(
    assertSameQueryCount(
      async () => {
        const read = await actors()
        return read.length > 3 ? read : [...read, await actors()]
      },
      addActors,
      3,
    ),
    /^AssertionError.*query_count_grows: 2 queries on 3 rows, 1 on 30/,
  )
})

test('a read that answers the same with ten times the rows proves nothing, and is refused', async () => {
  await assert.rejects(
    assertSameQueryCount(() => db()`select id from ledger.actor where user_id = 'second'`, addActors),
    /query_count_unproven/,
  )
})

test('counting ends with the read, whether it answers or fails', async () => {
  const { options } = db()
  const failure = new Error('the read fails')
  for (const read of [actors, () => Promise.reject(failure)]) {
    const before = options.debug
    await assertSameQueryCount(read, addActors).catch((error) => assert.equal(error, failure))
    assert.equal(options.debug, before)
    await db()`delete from ledger.actor`
  }
})
