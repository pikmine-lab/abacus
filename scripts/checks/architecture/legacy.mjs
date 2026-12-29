// What packages/core still names of the tables the modules took over. Each file
// that does is listed under `tables` in architecture/legacy.json, by the pull
// request that moves the table, and from then on the list only shrinks.
//
// `entries`, `looseTsconfigs` and `withoutTsconfig` only shrink too, from the
// first pull request whose base holds the file. `columns` is not compared: each
// step adds the columns of the module it migrates, written twice until their
// last reader goes.
//
// A table belongs to a module once a migration moves it to the module's schema,
// or creates it there.

import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { nothingToCheck, readJson, sourcesIn } from './files.mjs'
import { queriesOf } from './sql.mjs'

const LEGACY = 'architecture/legacy.json'
const CORE = 'packages/core/src'

/** `base` is the branch the work will join, such as origin/main. */
export function checkLegacy(root, base) {
  const migrations = readdirSync(join(root, 'migrations')).filter((name) => name.endsWith('.sql'))
  if (!migrations.length) return [nothingToCheck('migrations')]
  const sources = sourcesIn(root, CORE)
  if (!sources.length) return [nothingToCheck(CORE)]

  const legacy = readJson(root, LEGACY)
  const listed = legacy.tables
  const moved = movedTables(root, migrations)
  const findings = []

  for (const file of sources) {
    const named = queriesOf(readFileSync(join(root, file), 'utf8'), file).flatMap(({ tables }) => tables)
    const reported = new Set()
    for (const { schema, name, line } of named) {
      const table = moved.find(
        (known) => known === `${schema}.${name}` || (!schema && known.endsWith(`.${name}`)),
      )
      if (!table || listed[table]?.includes(file) || reported.has(table)) continue
      reported.add(table)
      const [owner] = table.split('.')
      findings.push({
        code: 'legacy_access_not_listed',
        file,
        line,
        message: `names ${table}, a table the module ${owner} owns. Call @abacus/${owner} instead. Only the pull request that moves the table may keep this access for now, by adding this file to "${table}" under "tables" in ${LEGACY}.`,
      })
    }
  }
  return [...findings, ...growth(root, base, legacy, migrations)]
}

/** What to do instead of adding a line to a list that has no module to wait for. */
const REMEDIES = {
  entries:
    'packages/core takes no new gesture or query. Remove the line, write the entry in packages/application with defineEntry, and what it does in the module that owns it.',
  looseTsconfigs:
    'no TypeScript project turns a strict option off any more. Remove the line, extend tsconfig.base.json without redefining its options, and fix the errors where they appear.',
  withoutTsconfig:
    'every package and every application has a tsconfig.json of its own. Remove the line, and write one that extends tsconfig.base.json.',
}

/**
 * The lines added since `base`: to `tables` for a module that `base` had
 * already migrated, to the lists of REMEDIES whatever they are.
 */
function growth(root, base, legacy, migrations) {
  let before
  try {
    before = readBase(root, base)
  } catch (error) {
    return [
      {
        code: 'base_unreadable',
        file: LEGACY,
        message: `the list could not be compared with ${base}: ${String(error.stderr || error.message).trim()}. Fetch it with its history (git fetch origin, or fetch-depth: 0 in the CI), then run this again.`,
      },
    ]
  }
  const migrated = new Set(
    movedTables(
      root,
      migrations.filter((name) => before.files.has(`migrations/${name}`)),
    ).map((table) => table.split('.')[0]),
  )
  const added = Object.entries(REMEDIES).flatMap(([list, remedy]) =>
    before.legacy
      ? legacy[list]
          .filter((line) => !before.legacy[list]?.includes(line))
          .map((line) => ({
            code: 'legacy_list_grew',
            file: LEGACY,
            message: `adds ${line} to "${list}", which only shrinks: ${remedy}`,
          }))
      : [],
  )
  const tables = Object.entries(legacy.tables).flatMap(([table, files]) => {
    const [owner] = table.split('.')
    if (!migrated.has(owner)) return []
    return files
      .filter((file) => !before.legacy?.tables[table]?.includes(file))
      .map((file) => ({
        code: 'legacy_list_grew',
        file: LEGACY,
        message: `adds ${file} to "${table}", but the module ${owner} is already migrated: its list only shrinks. Remove the line and have ${file} call @abacus/${owner}, which may need to export what is missing.`,
      }))
  })
  return [...tables, ...added]
}

/** The lists and the file names where the work left `base`. A base older than the lists has none. */
function readBase(root, base) {
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const start = git('merge-base', base, 'HEAD').trim()
  const files = new Set(git('ls-tree', '-r', '--name-only', start, '--', 'migrations', LEGACY).split('\n'))
  return { files, legacy: files.has(LEGACY) ? JSON.parse(git('show', `${start}:${LEGACY}`)) : undefined }
}

function movedTables(root, migrations) {
  return migrations.flatMap((name) => {
    const sql = readFileSync(join(root, 'migrations', name), 'utf8')
      .replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ')
      .replaceAll('"', '')
      .toLowerCase()
    return [
      ...[
        ...sql.matchAll(/\balter\s+table\s+(?:if\s+exists\s+)?(?:\w+\.)?(\w+)\s+set\s+schema\s+(\w+)/g),
      ].map(([, table, schema]) => `${schema}.${table}`),
      ...[...sql.matchAll(/\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?(\w+)\.(\w+)/g)]
        .filter(([, schema]) => schema !== 'public')
        .map(([, schema, table]) => `${schema}.${table}`),
    ]
  })
}
