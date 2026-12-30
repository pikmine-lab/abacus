import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { connect, localServer } from './rehearse-migration/local-postgres.mjs'
import { checkOut } from './rehearse-migration/previous-version.mjs'
import { run } from './rehearse-migration/processes.mjs'

/**
 * The version the migrations of the branch are applied over: the last commit
 * of `main` before 0037. It moves with what `read.mjs` calls in each version.
 */
const BEFORE = '666ee7094ca5053b371d31423b8f9d215afc4c73'
/** One quick test file of that version, in place of the forty the real run plays. */
const PREVIOUS_TESTS = 'test/referential.test.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const SCRIPT = 'scripts/rehearse-migration.sh'
const suffix = randomBytes(4).toString('hex')
const seeded = `abacus_test_rehearse_migration_${suffix}`
const role = `abacus_rehearse_migration_${suffix}`
const work = mkdtempSync(join(tmpdir(), 'rehearse-migration-test-'))
const backup = join(work, 'backup.sql.gz')

let server
let admin
/** What the seeded person entered: every name, and every amount. */
let names
let amounts

const psql = (database, ...statements) =>
  run('docker', [
    ...['exec', server, 'psql', '-U', 'abacus', '-d', database, '-qv', 'ON_ERROR_STOP=1'],
    ...statements.flatMap((statement) => ['-c', statement]),
  ])

/** The file Dokploy leaves: a custom-format dump, compressed. */
async function dump(database, file) {
  const args = ['exec', server, 'pg_dump', '-U', 'abacus', '-Fc', database]
  const { stdout } = await promisify(execFile)('docker', args, { encoding: 'buffer', maxBuffer: 2 ** 26 })
  writeFileSync(file, gzipSync(stdout))
}

/** A backup of the demo after `statements`, which are undone in the seeded database. */
async function backupWith(name, ...statements) {
  const [database, file] = [`${seeded}_${name}`, join(work, `${name}.sql.gz`)]
  await admin.unsafe(`create database ${database} template ${seeded}`)
  try {
    await psql(database, ...statements)
    await dump(database, file)
  } finally {
    await admin.unsafe(`drop database ${database} with (force)`)
  }
  return file
}

/** This version of the repository, with one more migration. */
function branchWith(name, sql) {
  const copy = join(work, name)
  mkdirSync(copy)
  for (const folder of ['migrations', 'packages', 'scripts'])
    cpSync(join(root, folder), join(copy, folder), { recursive: true, verbatimSymlinks: true })
  symlinkSync(join(root, 'node_modules'), join(copy, 'node_modules'))
  writeFileSync(join(copy, 'migrations', '9999_defect.sql'), sql)
  return copy
}

// Left in place, it makes the test runner the script starts skip every test.
const { NODE_TEST_CONTEXT: _, ...inherited } = process.env

const start = (file, { from = root, env = {} } = {}) =>
  spawn(join(from, SCRIPT), ['--before', BEFORE, '--tests', PREVIOUS_TESTS, file], {
    cwd: root,
    // A group of its own, as a terminal gives a command: a signal reaches all of it.
    detached: true,
    env: { ...inherited, GIT_DIR: gitDir, ...env },
  })

let gitDir
const outputs = []

async function finished(child) {
  let output = ''
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding('utf8').on('data', (text) => {
      output += text
    })
  const [code] = await once(child, 'close')
  outputs.push(output)
  return { code, output, last: output.trimEnd().split('\n').at(-1) }
}

const rehearse = (file, options) => finished(start(file, options))

/** What a rehearsal may leave: its databases and its folder. */
async function leftovers() {
  const rows =
    await admin`select datname from pg_database where datname ~ '^abacus(_test)?_rehearsal_[0-9]{8}_'`
  const folders = readdirSync(tmpdir()).filter((name) => /^abacus-rehearsal-\d{8}_/.test(name))
  return [...rows.map(({ datname }) => datname), ...folders]
}

before(async () => {
  server = await localServer()
  admin = connect('postgres')
  gitDir = (await run('git', ['rev-parse', '--absolute-git-dir'], { cwd: root })).stdout.trim()

  const previous = join(work, 'previous')
  mkdirSync(previous)
  await checkOut(root, BEFORE, previous)
  await admin.unsafe(`create database ${seeded} template template0`)
  await psql(seeded, ...['vector', 'pg_trgm', 'unaccent'].map((name) => `create extension ${name}`))
  const env = {
    ...process.env,
    DATABASE_URL: `postgresql://abacus:abacus@127.0.0.1:5544/${seeded}`,
    PUBLIC_URL: 'http://127.0.0.1:43180',
    MCP_URL: 'http://127.0.0.1:43180/mcp',
    BETTER_AUTH_SECRET: randomBytes(24).toString('hex'),
  }
  for (const file of ['packages/platform/src/migrate.ts', 'packages/data-seed/src/main.ts'])
    await run(process.execPath, [join(previous, file)], { env })

  // An account opened ahead of today, which the demo has not, and what a
  // production database carries: an owner and a reader this server knows not.
  await psql(
    seeded,
    `insert into account (user_id, name, behavior, opening_balance, opened_on)
     select id, 'Livret à venir', 'savings', 4321.09, current_date + 40 from auth_user`,
    `create role ${role}`,
    `alter table category owner to ${role}`,
    `grant select on movement to ${role}`,
  )
  await dump(seeded, backup)
  await psql(seeded, `reassign owned by ${role} to abacus`, `drop owned by ${role}`, `drop role ${role}`)

  const sql = connect(seeded)
  const texts = `
    select name from account union select institution from account
    union select name from actor union select note from actor union select alias from actor_alias
    union select name from category union select group_label from category union select name from card
    union select note from movement union select note from balance_check union select label from commitment
    union select name from activity union select name from asset union select reference from invoice
    union select name from auth_user union select email from auth_user`
  names = (await sql.unsafe(texts)).map(({ name }) => name).filter(Boolean)
  const numbers = await sql`
    select format('select %I::text as amount from %I.%I where %I is not null',
                  column_name, table_schema, table_name, column_name) as query
    from information_schema.columns
    where data_type = 'numeric' and table_schema not in ('pg_catalog', 'information_schema')
      and table_name in (select tablename from pg_tables)`
  amounts = (await sql.unsafe(numbers.map(({ query }) => query).join(' union '))).map(({ amount }) => amount)
  await sql.end()
  assert.ok(names.length > 50 && amounts.length > 100, 'the demo entered something to look for')
})

after(async () => {
  await admin.unsafe(`drop database if exists ${seeded} with (force)`)
  await admin.unsafe(`drop role if exists ${role}`)
  await admin.end()
  rmSync(work, { recursive: true, force: true })
})

/** Nothing the person entered shows: neither a name, nor an amount, nor anything written like one. */
function assertSaysNothing(output) {
  const said = output.toLowerCase()
  for (const name of names) assert.ok(!said.includes(name.toLowerCase()), `the output says "${name}"`)
  for (const amount of amounts)
    for (const written of [amount, amount.replace('.', ',')])
      if (written.length > 3) assert.ok(!output.includes(written), `the output says ${written}`)
  assert.doesNotMatch(output, /\d[.,]\d{2}(?!\d)/)
}

test('a run killed outright leaves its database, and the next one takes away that and nothing else', async () => {
  const neighbour = `abacus_rehearsal_${suffix}`
  await admin.unsafe(`create database ${neighbour}`)
  try {
    const killed = start(backup)
    const end = finished(killed)
    await saying(killed, 'Sauvegarde restaurée')
    process.kill(-killed.pid, 'SIGKILL')
    await end
    const left = await leftovers()
    assert.ok(left.some((name) => name.startsWith('abacus_rehearsal_')))
    assert.ok(left.some((name) => name.startsWith('abacus-rehearsal-')))

    const { code, output, last } = await rehearse(backup)
    assert.equal(code, 0, output)
    assert.match(output, /^Restes d'un lancement interrompu supprimés\.$/m)
    assert.equal(last, 'Verdict : la livraison peut partir.')
    assert.deepEqual(await leftovers(), [])
    const [kept] = await admin`select 1 from pg_database where datname = ${neighbour}`
    assert.ok(kept, 'a database this script did not make was dropped')
  } finally {
    await admin.unsafe(`drop database ${neighbour}`)
  }
})

/** Resolves once the run has printed this. */
function saying(child, text) {
  return new Promise((resolve, reject) => {
    let said = ''
    child.stdout.on('data', (part) => {
      said += part
      if (said.includes(text)) resolve()
    })
    child.once('close', () => reject(new Error(`ended before saying "${text}": ${said}`)))
  })
}

test('the demo goes through, a second run beside it: what was expected is counted apart, nothing else is said', async () => {
  const child = start(backup)
  const end = finished(child)
  await saying(child, 'Sauvegarde restaurée')
  const beside = await rehearse(backup)
  assert.equal(beside.code, 0, beside.output)
  assert.doesNotMatch(beside.output, /interrompu/)
  const { code, output } = await end
  assert.equal(code, 0, output)
  assert.match(
    output,
    new RegExp(
      `^${[
        "Avant : 666ee70\\. Après : [0-9a-f]+( et ce qui n'est pas commité)?\\.",
        'Sauvegarde restaurée\\.',
        'Migration : 0037_ledger\\.sql(, \\d{4}_\\w+\\.sql)*, en \\d+ ms\\.',
        '',
        'Soldes du jour : identique',
        "  attendu, V6 \\(une ouverture datée dans le futur ne compte qu'à partir de son jour\\) : 1 compte",
        'Courbe des soldes : identique',
        "  attendu, V1 \\(la courbe d'un compte de placement compte l'argent de ses opérations\\) : 3 comptes",
        'Totaux mensuels : identique',
        'Liens : identique',
        'Autres valeurs enregistrées : identique',
        'Valeurs que les nouvelles bornes refusent : aucune',
        'Tests de la version en service sur la base migrée \\(test/referential\\.test\\.ts seulement\\) : \\d+ réussis',
        '',
        'Durée totale : \\d+ s\\. Le fichier de sauvegarde est toujours là : à supprimer\\.',
        'Verdict : la livraison peut partir\\.',
      ].join('\n')}\n$`,
    ),
  )
})

const REFUSED = /^Verdict : la livraison ne doit pas partir/

test('a cent more on one movement stops the delivery', async () => {
  const from = branchWith(
    'cent',
    `update ledger.movement set amount = amount + 0.01
     where id = (select id from ledger.movement where kind = 'expense' and card_id is null and not ghost
                   and happened_on < current_date order by happened_on, id limit 1);`,
  )
  const { code, output, last } = await rehearse(backup, { from })
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  assert.match(output, /^Soldes du jour : 1 écart\n {2}compte [0-9a-f-]{36}, utilisateur \w+$/m)
  assert.match(output, /^Courbe des soldes : 1 écart$/m)
  assert.match(output, /^Totaux mensuels : 2 écarts$/m)
  assert.match(output, /^Autres valeurs enregistrées : 1 écart\n {2}movement [0-9a-f-]{36}$/m)
})

test('one link lost stops the delivery, though no balance moves', async () => {
  const from = branchWith(
    'link',
    `update ledger.movement set category_id = null
     where id = (select id from ledger.movement where category_id is not null order by id limit 1);`,
  )
  const { code, output, last } = await rehearse(backup, { from })
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  assert.match(output, /^Soldes du jour : identique$/m)
  assert.match(output, /^Liens : 1 écart\n {2}movement\.category_id [0-9a-f-]{36}$/m)
})

test('a note too long and a blank name, which nothing refused until now, stop the delivery', async () => {
  const file = await backupWith(
    'bounds',
    `update movement set note = repeat('x', 10001) where id = (select id from movement order by id limit 1)`,
    `update category set group_label = '  ' where id = (select id from category order by id limit 1)`,
  )
  const { code, output, last } = await rehearse(file)
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  assert.match(output, /^Liens : identique$/m)
  assert.match(
    output,
    /^Valeurs que les nouvelles bornes refusent : 2 valeurs\n {2}ledger\.category\.group_label [0-9a-f-]{36}\n {2}ledger\.movement\.note [0-9a-f-]{36}$/m,
  )
})

test('a migration that fails stops the delivery, and its message, which may quote a row, is not shown', async () => {
  const from = branchWith(
    'failing',
    `do $$ begin raise exception 'cannot keep %', (select name from ledger.account limit 1); end $$;`,
  )
  const { code, output, last } = await rehearse(backup, { from })
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  assert.match(output, /P0001/)
  assert.doesNotMatch(output, /cannot keep/)
})

test('the version in service failing on the migrated database stops the delivery', async () => {
  const from = branchWith(
    'incompatible',
    `alter table ledger.category add column colour text not null default 'grey';
     alter table ledger.category alter column colour drop default;`,
  )
  const { code, output, last } = await rehearse(backup, { from })
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  assert.match(output, /^Liens : identique$/m)
  // Every test that creates a category: a run where none is played also counts a failure.
  assert.match(output, /^Tests de la version en service .+ : \d+ échecs?\n {2}(?!aucun test)/m)
})

test('a restore that fails is told without the rows it quotes, on the screen and in the log of the server', async () => {
  // The rows only pass this check where the setting is given, and a dump does not carry it.
  const constraint = `checked_${suffix}`
  const file = await backupWith(
    'broken',
    `alter database ${seeded}_broken set abacus.checked = 'yes'`,
    `set abacus.checked = 'yes';
     alter table account add constraint ${constraint} check (coalesce(current_setting('abacus.checked', true), '') = 'yes')`,
  )
  const since = new Date().toISOString()
  const { code, output, last } = await rehearse(file)
  assert.equal(code, 2, output)
  assert.match(output, /^La sauvegarde ne se restaure pas : table "account"$/m)
  assert.equal(last, "Verdict : la répétition n'a pas pu se faire, la livraison n'est pas vérifiée.")
  // The server is shared: only what this restore made it log is looked for.
  const { stdout, stderr } = await run('docker', ['logs', '--since', since, server])
  assert.ok(!(stdout + stderr).includes(constraint), 'the server logged the row it refused')
})

test('a file that is not a whole backup is refused, an encrypted one included', async () => {
  const files = {
    'plain.sql.gz': gzipSync('-- PostgreSQL database dump\n'),
    'encrypted.sql.gz.age': 'age-encryption.org/v1\n-> X25519 abc\n',
    'cut.sql.gz': readFileSync(backup).subarray(0, 30_000),
  }
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(work, name), content)
    const { code, output, last } = await rehearse(join(work, name))
    assert.equal(code, 2, `${name}: ${output}`)
    assert.match(last, /^Verdict : la répétition n'a pas pu se faire/)
  }
  assert.equal((await rehearse(join(work, 'missing.sql.gz'))).code, 2)
})

test('a backup older than the version in service is brought to it first, one already migrated is refused', async () => {
  const older = await backupWith(
    'older',
    `alter table market.instrument set schema public;
     alter table market.instrument_price set schema public;
     alter table market.instrument_quote set schema public;
     drop schema market;
     alter table instrument add constraint instrument_kind_check check (true),
       add constraint instrument_price_source_check check (true);
     alter table instrument_price add constraint instrument_price_price_check check (true);
     alter table instrument_quote add constraint instrument_quote_price_check check (true);
     delete from schema_migrations where name = '0036_market.sql'`,
  )
  const { code, output } = await rehearse(older)
  assert.equal(code, 0, output)
  assert.match(
    output,
    /^Plus ancienne que la version en service : 0036_market\.sql d'abord\.\nMigration : 0037/m,
  )

  const migrated = await backupWith(
    'migrated',
    `insert into schema_migrations (name) values ('0037_ledger.sql')`,
  )
  const refused = await rehearse(migrated)
  assert.equal(refused.code, 2, refused.output)
  assert.match(refused.output, /^Cette sauvegarde est déjà passée par 0037_ledger\.sql\.$/m)
})

test('a server that is not the local container is refused before anything is written', async () => {
  // A docker that answers for another server: a remote context, or a tunnel on the local port.
  const bin = join(work, 'bin')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'docker'),
    '#!/bin/sh\ncase "$1" in ps) echo "abc pgvector/pgvector:pg16" ;; *) echo 7000000000000000000 ;; esac\n',
    { mode: 0o755 },
  )
  const { code, output } = await rehearse(backup, { env: { PATH: `${bin}:${process.env.PATH}` } })
  assert.equal(code, 2, output)
  assert.match(output, /n'est pas le conteneur local/)
})

for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGHUP', 129],
])
  test(`${signal} in the middle takes the database and the folder away`, async () => {
    const child = start(backup)
    const end = finished(child)
    await saying(child, 'Sauvegarde restaurée')
    process.kill(-child.pid, signal)
    const { code: exit, last } = await end
    assert.equal(exit, code)
    assert.equal(last, "Verdict : répétition interrompue, la livraison n'est pas vérifiée.")
    assert.deepEqual(await leftovers(), [])
  })

test('nothing is left, and no output said a name or an amount', async () => {
  assert.deepEqual(await leftovers(), [])
  assert.ok(outputs.length >= 17)
  for (const output of outputs) assertSaysNothing(output)
  assert.ok(existsSync(backup), 'the backup is the person’s: it stays')
})
