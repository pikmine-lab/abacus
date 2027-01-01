// The rehearsal itself, started by scripts/rehearse-migration.sh. Its order:
// restore the backup, bring it to the version in service, read it with that
// version, migrate it, read it with the branch, compare, drop it; then play
// the tests of the version in service on an empty migrated database.
//
// What the backup holds stays in the copy and in the memory of these
// processes. It is written to no file, and nothing of it is shown but
// identifiers: an error is told by its code, never by its message.

import { fork } from 'node:child_process'
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { compare, isClean, report } from './compare.mjs'
import * as postgres from './local-postgres.mjs'
import { checkOut, testPrevious } from './previous-version.mjs'
import { attempt, describe, endAll, launch, run, Stop } from './processes.mjs'
import { readInvestments, readPayments, readRecoveries, readTables } from './tables.mjs'

const HELP = `Usage : scripts/rehearse-migration.sh <fichier de sauvegarde>

Répète la migration de cette branche sur une copie de la production, et dit si la
livraison peut partir. À lancer depuis le dossier de la branche.

Le fichier : une sauvegarde d'abacus telle que Dokploy la dépose dans le stockage
que décrit vendors/infra (\`pg_dump -Fc\` compressé, malgré son nom en .sql.gz). Elle
n'est pas chiffrée : ce script ne demande aucune clé. Celle du stockage ne sert
qu'à télécharger le fichier, avant, avec l'outil de ton choix.

La copie va dans le Postgres local de compose.dev.yml, et disparaît à la fin, même
après un échec ou un Ctrl+C. Si la machine s'arrête en plein travail, le lancement
suivant fait le ménage. Le fichier de sauvegarde, lui, reste : à supprimer ensuite.

Rien de ce qui s'affiche ne contient un montant, un nom ou un libellé : des
identifiants, des jours, des mois et des nombres d'écarts. La sortie peut aller dans
la PR, sauf avec --amounts.

Options :
  --amounts           dit de combien d'euros bouge le total pour un actif sur plusieurs
                      comptes : cette sortie porte des montants, ne la publie pas
  --before <commit>   la version en service ; origin/main relu sur GitHub par défaut
  --tests <fichier>   un seul fichier de tests de cette version, pour essayer le script

Code de sortie : 0 si tout est identique ou attendu, 1 si la livraison ne doit pas
partir, 2 si la répétition n'a pas pu se faire, 128 ou plus si elle est interrompue.`

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const FOLDER = 'abacus-rehearsal-'
const say = (text) => console.log(text)
const git = async (...args) => (await run('git', args, { cwd: ROOT })).stdout.trim()

/** Runs a task of `read.mjs` with the code of a version. */
async function ask(folder, task, database, input) {
  const child = launch((own) =>
    fork(join(import.meta.dirname, 'read.mjs'), [folder, task], {
      ...own,
      env: { ...process.env, DATABASE_URL: postgres.urlOf(database) },
      // What it prints may quote a row, as what it throws.
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
    }),
  )
  return await new Promise((done) => {
    child.once('message', done)
    child.once('close', () => done({ failed: 'arrêt inattendu' }))
    child.send(input ?? null)
  })
}

async function mustDo(what, answer, refused = false) {
  const { result, failed } = await answer
  if (failed) throw new Stop(`${what} : ${failed}.`, { refused })
  return result
}

async function versionInService(given) {
  if (given) return await git('rev-parse', '--verify', '--end-of-options', `${given}^{commit}`)
  // Its own terminal: git may ask for the passphrase of a key.
  const fetched = await attempt('git', ['fetch', '--quiet', 'origin', 'main'], {
    cwd: ROOT,
    detached: false,
    stdio: ['inherit', 'pipe', 'pipe'],
  })
  if (fetched.code !== 0)
    throw new Stop('GitHub ne répond pas. Pour partir de la copie locale : `--before origin/main`.')
  return await git('rev-parse', 'origin/main')
}

async function removeLeftovers(admin) {
  const databases = await postgres.databasesOf(admin)
  const folders = readdirSync(tmpdir()).filter((name) => name.startsWith(FOLDER))
  const asDatabase = (folder) => `abacus_rehearsal_${folder.slice(FOLDER.length)}`
  const dead = await postgres.deadRuns(admin, [...databases, ...folders.map(asDatabase)])
  for (const id of dead) {
    for (const name of databases.filter((name) => postgres.isOf(name, id)))
      await postgres.dropDatabase(admin, name)
    rmSync(join(tmpdir(), FOLDER + id), { recursive: true, force: true })
  }
  if (dead.length) say("Restes d'un lancement interrompu supprimés.")
}

/** The migrations the copy went through; none when it is no database of abacus. */
async function migrationsOf(sql) {
  const [{ known }] = await sql`select to_regclass('public.schema_migrations') is not null as known`
  if (!known) throw new Stop("Cette sauvegarde n'est pas celle d'abacus.")
  return (await sql`select name from schema_migrations`).map(({ name }) => name)
}

/** The copy, before and after: what the migration changed, and how long it took. */
async function rehearseOnCopy({ container, file, compressed, previous, copy, amounts }) {
  await postgres.restore(container, file, compressed, copy)
  say('Sauvegarde restaurée.')

  const sql = postgres.connect(copy)
  try {
    const ahead = (await migrationsOf(sql)).filter((name) => !migrationsIn(previous).includes(name))
    if (ahead.length) throw new Stop(`Cette sauvegarde est déjà passée par ${ahead.join(', ')}.`)
    const caughtUp = await mustDo(
      'La sauvegarde ne se met pas à la version en service',
      ask(previous, 'migrate', copy),
    )
    if (caughtUp.applied.length)
      say(`Plus ancienne que la version en service : ${caughtUp.applied.join(', ')} d'abord.`)

    // A restored database has no statistics, and Postgres then reads years of prices in minutes.
    await sql`analyze`

    const people = await mustDo('La version en service ne lit pas la copie', ask(previous, 'before', copy))
    const [{ movements }] = await sql`select count(*)::int as movements from ledger.movement`
    if (!movements || !people.some(({ accounts }) => accounts.length))
      throw new Stop("Cette sauvegarde ne contient aucun mouvement : il n'y a rien à comparer.")
    const tables = await readTables(sql)
    const linksOf = async () => ({
      payments: await readPayments(sql),
      recoveries: await readRecoveries(sql),
      investments: await readInvestments(sql),
    })
    const links = await linksOf()

    const migration = await mustDo('La migration échoue', ask(ROOT, 'migrate', copy), true)
    say(
      migration.applied.length
        ? `Migration : ${migration.applied.join(', ')}, en ${migration.milliseconds} ms.`
        : "Migration : aucune, cette branche n'en ajoute pas.",
    )
    // Nor has a table the migration just filled.
    await sql`analyze`

    const after = await mustDo(
      'La nouvelle version ne lit pas la copie migrée',
      ask(ROOT, 'after', copy, people),
      true,
    )
    if (after.dayChanged) throw new Stop('Le jour a changé pendant la répétition : relance-la.')
    return [
      ...compare(
        { people, tables, ...links },
        { people: after.people, tables: await readTables(sql, tables), ...(await linksOf()) },
        { amounts },
      ),
      {
        title: 'Valeurs que les nouvelles bornes refusent',
        gaps: after.values.refused,
        apart: { bounds: after.values.lifted },
        none: 'aucune',
        some: 'valeur',
      },
    ]
  } finally {
    await sql.end()
  }
}

const migrationsIn = (folder) => readdirSync(join(folder, 'migrations'))

/** The version in service, on a database the migration already went through. */
async function previousStillWorks({ admin, previous, tests, only }) {
  const database = `${tests}_core`
  await postgres.createDatabase(admin, database)
  const sql = postgres.connect(database)
  try {
    for (const extension of ['vector', 'pg_trgm', 'unaccent'])
      await sql.unsafe(`create extension ${extension}`)
  } finally {
    await sql.end()
  }
  await mustDo('La migration échoue sur une base vide', ask(ROOT, 'migrate', database), true)
  const { passed, failed } = await testPrevious(previous, tests, only ? [only] : [])
  return {
    title: `Tests de la version en service sur la base migrée${only ? ` (${only} seulement)` : ''}`,
    gaps: failed,
    none: `${passed} réussis`,
    some: 'échec',
  }
}

/** Goes through the whole rehearsal, and says whether the delivery can go. */
async function rehearse(given, { before, tests: only, amounts = false }) {
  const file = resolve(given)
  const compressed = await postgres.isCompressed(file)
  const container = await postgres.localServer()
  const admin = postgres.connect('postgres')
  undoLater(() => admin.end())

  await removeLeftovers(admin)
  const { id, copy, tests } = await postgres.newRun(admin)
  const previous = join(tmpdir(), FOLDER + id)
  undoLater(() => rmSync(previous, { recursive: true, force: true }))
  mkdirSync(previous, { mode: 0o700 })

  const commit = await versionInService(before)
  const changed = await git('status', '--porcelain')
  const head = `${(await git('rev-parse', 'HEAD')).slice(0, 7)}${changed ? " et ce qui n'est pas commité" : ''}`
  say(`Avant : ${commit.slice(0, 7)}. Après : ${head}.`)
  await checkOut(ROOT, commit, previous)

  undoLater(() => postgres.dropDatabase(admin, copy))
  await postgres.createDatabase(admin, copy)
  const checks = await rehearseOnCopy({ container, file, compressed, previous, copy, amounts })
  await postgres.dropDatabase(admin, copy)
  if (amounts) say('\nCette sortie porte des montants : ne la publie pas.')
  say(`\n${report(checks)}`)

  undoLater(() => postgres.dropDatabase(admin, `${tests}_core`))
  const last = await previousStillWorks({ admin, previous, tests, only })
  say(report([last]))
  return isClean([...checks, last])
}

/** What to undo, the last thing done first. Nothing new is made once cleaning up has started. */
const cleaning = []
function undoLater(undo) {
  if (leaving) throw new Stop('Interrompu.')
  cleaning.push(undo)
}

async function cleanUp() {
  await endAll()
  let whole = true
  for (const undo of cleaning.splice(0).reverse())
    try {
      await undo()
    } catch {
      whole = false
    }
  if (!whole)
    say(
      "La copie n'a pas pu être supprimée : relance ce script quand le Postgres local répond, il fera le ménage.",
    )
  return whole
}

const VERDICTS = {
  0: 'la livraison peut partir.',
  1: 'la livraison ne doit pas partir.',
  2: "la répétition n'a pas pu se faire, la livraison n'est pas vérifiée.",
}

let leaving = false
async function leave(code, verdict = VERDICTS[code]) {
  if (leaving) return
  leaving = true
  const whole = await cleanUp()
  say(`Verdict : ${verdict}`)
  process.exit(whole ? code : code || 2)
}

// A closed terminal takes the output away, and cleaning up still has to end.
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {})
for (const [signal, number] of Object.entries({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }))
  process.on(signal, () => leave(128 + number, "répétition interrompue, la livraison n'est pas vérifiée."))

let options
try {
  options = parseArgs({
    allowPositionals: true,
    options: {
      ...{ help: { type: 'boolean', short: 'h' }, amounts: { type: 'boolean' } },
      ...{ before: { type: 'string' }, tests: { type: 'string' } },
    },
  })
} catch {
  options = { values: {}, positionals: [] }
}
const { values, positionals } = options
if (values.help || positionals.length !== 1) {
  say(HELP)
  process.exit(values.help ? 0 : 2)
}

const start = performance.now()
try {
  const clean = await rehearse(positionals[0], values)
  say(
    `\nDurée totale : ${Math.round((performance.now() - start) / 1000)} s. Le fichier de sauvegarde est toujours là : à supprimer.`,
  )
  await leave(clean ? 0 : 1)
} catch (error) {
  // An interruption ends what was running, which then fails: it has its own verdict.
  if (!leaving) say(error instanceof Stop ? error.message : `Erreur inattendue : ${describe(error)}.`)
  await leave(error.refused ? 1 : 2)
}
