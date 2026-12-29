// What packages/core still names of the tables the modules took over. Each file
// that does is listed under `tables` in architecture/legacy.json, by the pull
// request that moves the table, and from then on the list only shrinks.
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

  const { tables: listed } = readJson(root, LEGACY)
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
  return [...findings, ...growth(root, base, listed, migrations)]
}

/** The lines added since `base` for a module that `base` had already migrated. */
function growth(root, base, listed, migrations) {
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
  return Object.entries(listed).flatMap(([table, files]) => {
    const [owner] = table.split('.')
    if (!migrated.has(owner)) return []
    return files
      .filter((file) => !before.tables[table]?.includes(file))
      .map((file) => ({
        code: 'legacy_list_grew',
        file: LEGACY,
        message: `adds ${file} to "${table}", but the module ${owner} is already migrated: its list only shrinks. Remove the line and have ${file} call @abacus/${owner}, which may need to export what is missing.`,
      }))
  })
}

/** The list and the file names where the work left `base`. A base older than the list has an empty one. */
function readBase(root, base) {
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const start = git('merge-base', base, 'HEAD').trim()
  const files = new Set(git('ls-tree', '-r', '--name-only', start, '--', 'migrations', LEGACY).split('\n'))
  return { files, tables: files.has(LEGACY) ? JSON.parse(git('show', `${start}:${LEGACY}`)).tables : {} }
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
