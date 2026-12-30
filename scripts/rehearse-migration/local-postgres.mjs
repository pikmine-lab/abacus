// The Postgres of compose.dev.yml, the only server a rehearsal ever writes to:
// its address is written here and taken from no argument nor variable.

import { createReadStream } from 'node:fs'
import { createRequire } from 'node:module'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { attempt, Stop } from './processes.mjs'

// The driver belongs to the package that opens the connections of abacus.
const postgres = createRequire(new URL('../../packages/platform/package.json', import.meta.url))('postgres')

const PORT = 5544
const IMAGE = 'pgvector/pgvector:pg16'

export const urlOf = (database) => `postgresql://abacus:abacus@127.0.0.1:${PORT}/${database}`

export const connect = (database) => postgres(urlOf(database), { max: 1, onnotice: () => {} })

/**
 * The container of that server. A tunnel may hold the local port, and docker
 * may talk to another machine: the server behind each has to be the same one.
 */
export async function localServer() {
  const start = 'Lance `nr db:up` depuis le dossier principal, puis recommence.'
  const listed = await attempt('docker', [
    ...['ps', '--filter', `publish=${PORT}`, '--format', '{{.ID}} {{.Image}}'],
  ])
  const [container, image] = listed.stdout.trim().split(' ')
  if (listed.code !== 0 || !container) throw new Stop(`Le Postgres local ne tourne pas. ${start}`)

  const identity = 'select system_identifier::text as id from pg_control_system()'
  const inside = await attempt('docker', [
    ...['exec', container, 'psql', '-U', 'abacus', '-d', 'postgres', '-Atc', identity],
  ])
  const sql = connect('postgres')
  try {
    const [{ id }] = await sql.unsafe(identity)
    if (image !== IMAGE || inside.stdout.trim() !== id)
      throw new Stop(`Ce qui répond sur le port ${PORT} n'est pas le conteneur local : rien n'a été écrit.`)
  } catch (error) {
    if (error instanceof Stop) throw error
    throw new Stop(`Le Postgres local ne répond pas sur le port ${PORT}. ${start}`)
  } finally {
    await sql.end()
  }
  return container
}

/**
 * The names of a run: its databases and its folder. The run holds the lock of
 * its id for as long as it lives, and Postgres lets go of it with the
 * connection, however the run ends.
 */
const OWNED = /^abacus(?:_test)?_rehearsal_(\d{8}_\d{6}_[0-9a-f]{6})(?:_core)?$/
const lockOf = (id) => `hashtextextended('abacus:rehearsal:${id}', 0)`

export async function newRun(admin) {
  const [{ id }] = await admin`
    select to_char(now(), 'YYYYMMDD_HH24MISS_') || substr(md5(random()::text), 1, 6) as id`
  await admin.unsafe(`select pg_advisory_lock(${lockOf(id)})`)
  return { id, copy: `abacus_rehearsal_${id}`, tests: `abacus_test_rehearsal_${id}` }
}

/** The ids of the runs that ended without cleaning up, among the names given. */
export async function deadRuns(admin, names) {
  const dead = []
  for (const id of new Set(names.flatMap((name) => OWNED.exec(name)?.[1] ?? []))) {
    const [{ free }] = await admin.unsafe(`select pg_try_advisory_lock(${lockOf(id)}) as free`)
    if (!free) continue
    await admin.unsafe(`select pg_advisory_unlock(${lockOf(id)})`)
    dead.push(id)
  }
  return dead
}

export async function databasesOf(admin) {
  const rows = await admin`select datname from pg_database where datname ~ '_rehearsal_'`
  return rows.map(({ datname }) => datname).filter((name) => OWNED.test(name))
}

export const isOf = (name, id) => OWNED.exec(name)?.[1] === id

export async function createDatabase(admin, name) {
  await admin.unsafe(`create database ${name} template template0`)
  // An error of Postgres quotes the row it failed on, and the log of the
  // container outlives the copy.
  await admin.unsafe(`alter database ${name} set log_min_messages = 'panic'`)
  await admin.unsafe(`alter database ${name} set log_min_error_statement = 'panic'`)
}

export async function dropDatabase(admin, name) {
  await admin.unsafe(`drop database if exists ${name} with (force)`)
}

const GZIP = Buffer.from([0x1f, 0x8b])
const CUSTOM_FORMAT = Buffer.from('PGDMP')

async function startOf(file, length, ...through) {
  const stream = createReadStream(file)
  const read = through.reduce((from, to) => from.pipe(to), stream)
  stream.on('error', (error) => read.destroy(error))
  try {
    for await (const chunk of read) return chunk.subarray(0, length)
    return Buffer.alloc(0)
  } finally {
    stream.destroy()
  }
}

/** Whether a backup is compressed, once sure it is one: `pg_dump -Fc`, through gzip or not. */
export async function isCompressed(file) {
  try {
    const compressed = (await startOf(file, 2)).equals(GZIP)
    const start = await startOf(file, 5, ...(compressed ? [createGunzip()] : []))
    if (start.equals(CUSTOM_FORMAT)) return compressed
  } catch (error) {
    if (error.code === 'ENOENT') throw new Stop("Ce fichier n'existe pas.")
  }
  throw new Stop(
    "Ce fichier n'est pas une sauvegarde d'abacus : elle est au format `pg_dump -Fc`, compressée par gzip ou non, et jamais chiffrée.",
  )
}

/**
 * What a failed restore stopped at: a table, or a statement of the schema, which
 * the migrations of this repository wrote. The rest of the message quotes rows.
 */
function stoppedAt(stderr) {
  const [, table, statement] =
    /^(?:pg_restore: error: COPY failed for (table "\w+")|Command was: (.{1,120}))/m.exec(stderr) ?? []
  return table ?? statement
}

/**
 * Restores the backup. Owners and grants are left out: the roles of production
 * do not exist here, and none of them decides what a row holds. Any other
 * error stops everything: a copy with a part missing would prove nothing.
 */
export async function restore(container, file, compressed, database) {
  const { code, stderr, inputError } = await attempt(
    'docker',
    [
      ...['exec', '-i', container, 'pg_restore', '-U', 'abacus', '-d', database],
      ...['--exit-on-error', '--no-owner', '--no-privileges'],
    ],
    {
      input: (stdin) =>
        compressed
          ? pipeline(createReadStream(file), createGunzip(), stdin)
          : pipeline(createReadStream(file), stdin),
    },
  )
  if (inputError?.code?.startsWith('Z_')) throw new Stop('Le fichier de sauvegarde est incomplet ou abîmé.')
  if (code === 0 && !inputError) return
  throw new Stop(`La sauvegarde ne se restaure pas : ${stoppedAt(stderr) ?? 'raison non reconnue'}`)
}
