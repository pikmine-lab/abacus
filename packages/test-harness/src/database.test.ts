import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { after, test } from 'node:test'
import postgres, { type Sql } from 'postgres'
import { assertTestDatabase, dropTestDatabases, packageDatabaseUrl, prepareTestDatabase } from './database.ts'

/**
 * Each package of each worktree tests against its own database, and nothing
 * runs against a database that is not a test one. These tests create and drop
 * databases of their own on the local server, under a prefix nobody else uses.
 */

const root = new URL('../../../', import.meta.url)
const server = new URL(process.env.TEST_DATABASE_URL ?? 'postgresql://abacus:abacus@127.0.0.1:5544/x')
const run = `abacus_test_selftest${process.pid}`

function urlOf(name: string): string {
  const url = new URL(server)
  url.pathname = `/${name}`
  return url.toString()
}

async function query<T>(name: string, run: (sql: Sql) => Promise<T>): Promise<T> {
  const sql = postgres(urlOf(name), { onnotice: () => {} })
  try {
    return await run(sql)
  } finally {
    await sql.end()
  }
}

const databases = () =>
  query('postgres', async (sql) =>
    (await sql`select datname from pg_database`).map((row) => row.datname as string),
  )

// Each base the tests below use, dropped by name: a drop reaches its own packages only.
after(async () => {
  for (const base of ['a', 'one', 'two', 'drop', 'dropother', 'br', 'br_longer', 'mark'])
    await dropTestDatabases(urlOf(`${run}_${base}`))
})

test('a database whose name is not a test one is refused, before anything is written', async () => {
  for (const name of ['abacus', 'abacus_main', 'abacus_test', 'abacus_189_freeze', 'abacus_test_']) {
    assert.throws(
      () => assertTestDatabase(urlOf(name)),
      (error: Error & { code?: string }) =>
        error.code === 'not_a_test_database' && error.message.includes(name),
      name,
    )
  }
  const missing = `abacus_selftest${process.pid}`
  await assert.rejects(prepareTestDatabase(urlOf(missing)), { code: 'not_a_test_database' })
  assert.ok(!(await databases()).includes(missing), 'the refused database was created')
})

test('a package database is named after the base and the package', () => {
  const base = urlOf('abacus_test_189_x')
  assert.equal(new URL(packageDatabaseUrl(base, '@abacus/core')).pathname, '/abacus_test_189_x_core')
  assert.equal(
    new URL(packageDatabaseUrl(base, '@abacus/data-seed')).pathname,
    '/abacus_test_189_x_data_seed',
  )
  assert.equal(
    new URL(packageDatabaseUrl(base, '@abacus/use-cases')).pathname,
    '/abacus_test_189_x_use_cases',
  )
})

// Postgres cuts a database name at 63 bytes: past that, two packages would share one.
const longBranch = (letter: string) => `${run}_${letter.repeat(60)}`

test('a long branch keeps one database per package, each under the length Postgres keeps', () => {
  const packages = ['core', 'mcp', 'web', 'data-seed', 'use-cases', 'use-case-language', 'test-harness']
  const names = [longBranch('l'), longBranch('m')].flatMap((branch) =>
    packages.map((name) => new URL(packageDatabaseUrl(urlOf(branch), `@abacus/${name}`)).pathname.slice(1)),
  )
  for (const name of names) {
    assert.ok(Buffer.byteLength(name) <= 63, `${name} is ${Buffer.byteLength(name)} bytes`)
    assert.doesNotThrow(() => assertTestDatabase(urlOf(name)), name)
  }
  assert.equal(new Set(names).size, names.length)
})

test('dropping a long branch drops its package databases', async () => {
  const base = urlOf(longBranch('d'))
  const core = packageDatabaseUrl(base, '@abacus/core')
  const mcp = packageDatabaseUrl(base, '@abacus/mcp')
  await prepareTestDatabase(core)
  await prepareTestDatabase(mcp)
  const names = [core, mcp].map((url) => new URL(url).pathname.slice(1))
  const created = await databases()
  for (const name of names) assert.ok(created.includes(name), `${name} was not created`)
  await dropTestDatabases(base)
  const left = await databases()
  for (const name of names) assert.ok(!left.includes(name), `${name} was not dropped`)
})

test('a test database is created on first use, with its extensions, and migrated', async () => {
  const name = `${run}_a_core`
  await prepareTestDatabase(urlOf(name))
  await prepareTestDatabase(urlOf(name))
  const migrations = readdirSync(new URL('migrations/', root)).filter((file) => file.endsWith('.sql'))
  await query(name, async (sql) => {
    const [{ count }] = await sql`select count(*)::int as count from schema_migrations`
    assert.equal(count, migrations.length)
    const extensions = (await sql`select extname from pg_extension`).map((row) => row.extname as string)
    for (const extension of ['vector', 'pg_trgm', 'unaccent'])
      assert.ok(extensions.includes(extension), extension)
  })
})

// `nr setup` drops a marked database once its worktree is gone, and only a marked one.
test('a test database created from a worktree is marked with it, elsewhere it is not', async () => {
  const name = `${run}_mark_core`
  await prepareTestDatabase(urlOf(name))
  const git = (flag: string) =>
    execFileSync('git', ['rev-parse', '--path-format=absolute', flag], { cwd: root, encoding: 'utf8' }).trim()
  const expected = git('--git-dir') === git('--git-common-dir') ? null : `worktree ${git('--git-dir')}`
  await query('postgres', async (sql) => {
    const [{ mark }] =
      await sql`select shobj_description(oid, 'pg_database') as mark from pg_database where datname = ${name}`
    assert.equal(mark, expected)
  })
})

test('two branches get two databases, and a write in one is absent from the other', async () => {
  const one = `${run}_one_core`
  const two = `${run}_two_core`
  await prepareTestDatabase(urlOf(one))
  await prepareTestDatabase(urlOf(two))
  await query(one, async (sql) => {
    await sql`insert into schema_migrations (name) values ('marker')`
  })
  await query(two, async (sql) => {
    assert.equal((await sql`select 1 from schema_migrations where name = 'marker'`).length, 0)
  })
})

test('dropping a base drops every package database under it, and only those', async () => {
  const base = `${run}_drop`
  const other = `${run}_dropother_core`
  await prepareTestDatabase(urlOf(`${base}_core`))
  await prepareTestDatabase(urlOf(`${base}_mcp`))
  await prepareTestDatabase(urlOf(other))
  await dropTestDatabases(urlOf(base))
  const left = await databases()
  assert.ok(!left.includes(`${base}_core`))
  assert.ok(!left.includes(`${base}_mcp`))
  assert.ok(left.includes(other))
})

test('dropping a branch leaves a branch whose name it begins', async () => {
  const short = `${run}_br`
  const long = `${run}_br_longer`
  await prepareTestDatabase(urlOf(`${short}_core`))
  await prepareTestDatabase(urlOf(`${long}_core`))
  await dropTestDatabases(urlOf(short))
  const left = await databases()
  assert.ok(!left.includes(`${short}_core`))
  assert.ok(left.includes(`${long}_core`))
})
