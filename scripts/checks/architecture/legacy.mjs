// What packages/core still names of the tables the modules took over. Each file
// that does is listed under `tables` in architecture/legacy.json, by the pull
// request that moves the table, and from then on the list only shrinks.
//
// `schemaLogic` follows the same rule: the pull request that moves a table may
// list the logic it keeps, and from then on the list only shrinks. `entries`,
// `looseTsconfigs` and `withoutTsconfig` only shrink too, from the first pull
// request whose base holds the file, and the numbers of `interfaceAmounts` only
// go down, from the first one whose base holds the list. `columns` is not
// compared: each step adds the columns of the module it migrates, written twice
// until their last reader goes.
//
// A table belongs to a module once a migration moves it to the module's schema,
// or creates it there.
//
// A migration runs while the version in service still answers, and that version
// may come back after it. So a column, a view or a table goes in a later pull
// request than its last reader in packages/core: legacy_dropped_early refuses it
// while packages/core names it, and as long as it did where the work left the
// base. What CASCADE takes along is not seen.

import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SyntaxKind } from 'typescript/ast'
import { isSource, nothingToCheck, readJson, sourcesIn } from './files.mjs'
import { parse, queriesOf } from './sql.mjs'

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

  let before
  try {
    before = readBase(root, base)
  } catch (error) {
    return [
      ...findings,
      {
        code: 'base_unreadable',
        file: LEGACY,
        message: `the list could not be compared with ${base}: ${String(error.stderr || error.message).trim()}. Fetch it with its history (git fetch origin, or fetch-depth: 0 in the CI), then run this again.`,
      },
    ]
  }
  return [
    ...findings,
    ...growth(root, before, legacy, migrations),
    ...droppedEarly(root, before, sources, migrations),
  ]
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
 * The lines added since the base: to `tables` and `schemaLogic` for a module
 * the base had already migrated, to the lists of REMEDIES whatever they are,
 * and the calculations added to `interfaceAmounts`.
 */
function growth(root, before, legacy, migrations) {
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
  const logic = legacy.schemaLogic
    .filter((line) => migrated.has(line.split('.')[0]) && !before.legacy?.schemaLogic?.includes(line))
    .map((line) => ({
      code: 'legacy_list_grew',
      file: LEGACY,
      message: `adds ${line} to "schemaLogic", but the module is already migrated: its list only shrinks. Remove the line, take the logic out of the migration, and write it in the code of the module.`,
    }))
  const allowed = before.legacy?.interfaceAmounts
  const amounts = Object.entries(allowed ? legacy.interfaceAmounts : {})
    .filter(([file, count]) => count > (allowed[file] ?? 0))
    .map(([file, count]) => ({
      code: 'legacy_list_grew',
      file: LEGACY,
      message: `allows ${file} ${count} calculations on amounts under "interfaceAmounts" instead of ${allowed[file] ?? 0}: these numbers only go down. Put the former one back, and have an entry of packages/application answer with the figure.`,
    }))
  return [...tables, ...logic, ...amounts, ...added]
}

/** The migrations of this work that take away what packages/core names, now or where it left the base. */
function droppedEarly(root, before, sources, migrations) {
  const added = migrations.filter((name) => !before.files.has(`migrations/${name}`)).sort()
  const dropped = goneAfter(root, added)
  if (!dropped.length) return []
  const now = namedBy(sources.map((file) => [file, readFileSync(join(root, file), 'utf8')]))
  const then = namedBy(
    [...before.files]
      .filter((file) => file.startsWith(`${CORE}/`) && isSource(file))
      .map((file) => [file, before.read(file)]),
  )
  return dropped.flatMap(({ file, line, table, column }) => {
    const what = column ? `${table}.${column}` : table
    const finding = (message) => [{ code: 'legacy_dropped_early', file, line, message }]
    const reader = now(table, column)
    if (reader)
      return finding(
        `takes away ${what}, which ${reader} still names. Keep it: remove its last reader from packages/core first, then drop it in a later pull request.`,
      )
    const former = then(table, column)
    return former
      ? finding(
          `takes away ${what}, which ${former} named where this work left the base. The version in service reads it until the new one takes over, and again after a roll back: keep it, and drop it in a later pull request, once this one is deployed.`,
        )
      : []
  })
}

/**
 * What is missing once these migrations have run: { file, line, table,
 * column? }, a view being a table here. What one drops and puts back is not.
 */
function goneAfter(root, migrations) {
  const gone = new Map()
  const bare = (name) => name.split('.').at(-1)
  for (const name of migrations) {
    const file = `migrations/${name}`
    const sql = statementsOf(readFileSync(join(root, file), 'utf8'))
    for (const { 0: statement, index: start } of sql.matchAll(/[^;]+/g)) {
      const drop = (table, column, at) => {
        const line = sql.slice(0, start + at).split('\n').length
        gone.set(`${table}.${column ?? ''}`, { file, line, table, column })
      }
      const found = (pattern) => [...statement.matchAll(pattern)]
      const [altered] = found(
        /\balter\s+(?:table|view|materialized\s+view)\s+(?:if\s+exists\s+)?(?:only\s+)?([\w.]+)/g,
      )
      const table = altered && bare(altered[1])

      for (const { 1: names, index } of found(
        /\bdrop\s+(?:table|view|materialized\s+view)\s+(?:if\s+exists\s+)?([\w.]+(?:\s*,\s*[\w.]+)*)/g,
      ))
        for (const dropped of names.split(',')) drop(bare(dropped.trim()), undefined, index)
      for (const [, created] of found(
        /\bcreate\s+(?:or\s+replace\s+)?(?:table|view|materialized\s+view)\s+(?:if\s+not\s+exists\s+)?([\w.]+)/g,
      ))
        gone.delete(`${bare(created)}.`)
      if (!table) continue

      for (const { 1: column, index } of found(
        /\bdrop\s+(?:column\s+)?(?:if\s+exists\s+)?(?!(?:constraint|not|default|identity|expression)\b)(\w+)/g,
      ))
        drop(table, column, index)
      for (const { 1: from, 2: to, index } of found(/\brename\s+(?:column\s+)?(?:(\w+)\s+)?to\s+(\w+)/g)) {
        drop(table, from, index)
        gone.delete(from ? `${table}.${to}` : `${to}.`)
      }
      for (const [, column] of found(/\badd\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?(?!constraint\b)(\w+)/g))
        gone.delete(`${table}.${column}`)
    }
  }
  return [...gone.values()]
}

/**
 * Where these files of packages/core name a table, or a column of it: the
 * first place, or undefined. A column is looked for in the queries of the files
 * that name its table, under any name the table takes there. When a query takes
 * whole rows of it, the property that would hold the column counts too, in any
 * file: `spendingLimit` for `spending_limit`, whatever the object it is read on.
 */
function namedBy(files) {
  const read = files.map(([file, source]) => ({ file, source, queries: queriesOf(source, file) }))
  return (table, column) => {
    let whole = false
    for (const { file, queries } of read) {
      const named = queries.flatMap(({ tables }) => tables).find(({ name }) => name === table)
      if (!named) continue
      if (!column) return `${file}:${named.line}`
      const sources = queries.flatMap((query) => query.sources)
      // A fragment may use the names of the query it goes in, written elsewhere in the file.
      const columns = queries.flatMap((query) =>
        query.columns.filter(({ qualifier }) => {
          const isNamed = ({ name, alias }) => !qualifier || qualifier === alias || qualifier === name
          const own = query.sources.filter(isNamed)
          const known = own.length ? own : sources.filter(isNamed)
          return !known.length || known.some(({ name }) => name === table)
        }),
      )
      const place = columns.find(({ name }) => name === column)
      if (place) return `${file}:${place.line}`
      whole ||=
        columns.some(({ name }) => name === '*') ||
        queries.some((query) => query.whole && query.sources.some(({ name }) => name === table))
    }
    if (!whole) return
    const property = column.replace(/_(\w)/g, (_, letter) => letter.toUpperCase())
    for (const { file, source } of read) {
      const at = propertyIn(parse(source, file), property)
      if (at !== undefined) return `${file}:${source.slice(0, at).split('\n').length}`
    }
  }
}

/** Where a tree holds this name, as an identifier or as the text of a key; undefined when it does not. */
function propertyIn(node, name) {
  const holds = node.kind === SyntaxKind.Identifier || node.kind === SyntaxKind.StringLiteral
  if (holds && node.text === name) return node.end
  let at
  node.forEachChild((child) => {
    at ??= propertyIn(child, name)
  })
  return at
}

/**
 * What the checks compare with where the work left `base`: its lists, which a
 * base older than them does not have, the names of its files, and `read`, the
 * content of one.
 */
function readBase(root, base) {
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const start = git('merge-base', base, 'HEAD').trim()
  const files = new Set(
    git('ls-tree', '-r', '--name-only', start, '--', 'migrations', LEGACY, CORE).split('\n'),
  )
  const read = (file) => git('show', `${start}:${file}`)
  return { files, legacy: files.has(LEGACY) ? JSON.parse(read(LEGACY)) : undefined, read }
}

/** A migration in lower case, without its comments nor its quotes, each word still on its line. */
const statementsOf = (migration) =>
  migration
    .replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '))
    .replaceAll('"', '')
    .toLowerCase()

function movedTables(root, migrations) {
  return migrations.flatMap((name) => {
    const sql = statementsOf(readFileSync(join(root, 'migrations', name), 'utf8'))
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
