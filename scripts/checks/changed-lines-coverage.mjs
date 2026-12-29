// At least 80 % of the lines of code a pull request changes in the packages are
// run by a test.
//
// The threshold is on the changed lines, all packages together: old code nobody
// touches is not held against anyone. A file no test loads counts for zero, and
// a file moved as is does not count: only the lines changed on the way do.
//
// Reads the lcov report each package leaves in coverage/ when its tests run.
// A line is covered when at least one report ran it, since a package is also
// run by the tests of those that use it. The reports list every line of a file,
// comments, blank lines and types included: those are left out here, or a
// commented file would pass for a tested one.
//
// Not measured: tests, drivers, the use cases and their language, which are
// tests themselves, and the applications, which leave no report.
//
// Refused: changed_lines_below_threshold.
//
// Usage: node scripts/checks/changed-lines-coverage.mjs [--base <ref>]

import { execFileSync } from 'node:child_process'
import { existsSync, globSync, readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { posix } from 'node:path'
import { parseArgs } from 'node:util'

const THRESHOLD = 80
const MEASURED = /^packages\/(?!use-cases\/|use-case-language\/)[^/]+\/src\/.+\.(ts|mts|js|mjs)$/
const TEST_CODE = /\.test\.\w+$|\/(test|driver)\//

const { base } = parseArgs({ options: { base: { type: 'string', default: 'origin/main' } } }).values
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 2 ** 30 })
const packageOf = (file) => file.split('/').slice(0, 2).join('/')

/**
 * The lines each file gained since the branch left the base. Breaking rewrites
 * lets git follow a file whose old path became a re-export of the new one:
 * without it, the whole file would count as new. No path is given to git, which
 * would otherwise not see where a file comes from.
 */
function changedLines() {
  const diff = git(
    ...['-c', 'core.quotepath=off', 'diff', '--unified=0', '--no-color', '--no-ext-diff'],
    ...['--src-prefix=a/', '--dst-prefix=b/', '--diff-filter=d'],
    ...['--find-renames', '--break-rewrites=50%/100%', '-l0'],
    git('merge-base', base, 'HEAD').trim(),
  )
  const changed = new Map()
  let lines
  // Without context, a content line starts with + or -: the others are git's own.
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) lines = undefined
    else if (!lines && line.startsWith('+++ b/')) {
      lines = []
      changed.set(line.slice('+++ b/'.length).trimEnd(), lines)
    } else if (line.startsWith('@@ ')) {
      const [, start, count = '1'] = line.match(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/)
      for (let i = 0; i < Number(count); i++) lines.push(Number(start) + i)
    }
  }
  return changed
}

/** The numbers of the lines that hold code, once types, comments and blank lines are out. */
function codeLines(file) {
  const kept = new Set()
  let inComment = false
  // Types are replaced by spaces: every line keeps its number.
  for (const [index, line] of stripTypeScriptTypes(readFileSync(file, 'utf8')).split('\n').entries()) {
    let text = line.trim()
    if (!inComment && text.startsWith('/*')) {
      inComment = true
      text = text.slice(2)
    }
    if (inComment) {
      const end = text.indexOf('*/')
      if (end === -1) continue
      inComment = false
      text = text.slice(end + 2).trim()
    }
    if (text && !text.startsWith('//')) kept.add(index + 1)
  }
  return kept
}

/** The lines the tests ran, by file: a report names its files from its own package. */
function linesRun() {
  const run = new Map()
  for (const report of globSync('packages/*/coverage/lcov.info')) {
    let lines
    for (const line of readFileSync(report, 'utf8').split('\n')) {
      if (line.startsWith('SF:')) {
        const file = posix.join(packageOf(report), line.slice('SF:'.length))
        if (!run.has(file)) run.set(file, new Set())
        lines = run.get(file)
      } else if (line.startsWith('DA:')) {
        const [number, count] = line.slice('DA:'.length).split(',').map(Number)
        if (count > 0) lines.add(number)
      }
    }
  }
  return run
}

/** 2, 3, 6 reads 2-3, 6. */
function ranges(numbers) {
  const found = []
  for (const number of numbers) {
    const last = found.at(-1)
    if (last?.[1] === number - 1) last[1] = number
    else found.push([number, number])
  }
  return found.map(([from, to]) => (from === to ? from : `${from}-${to}`)).join(', ')
}

// Rounded down: 79.96 % is not 80 %.
const percent = ({ covered, total }) => `${(Math.floor((covered * 1000) / total) / 10).toFixed(1)} %`

const run = linesRun()
const files = [...changedLines()]
  .filter(([file]) => MEASURED.test(file) && !TEST_CODE.test(file))
  .map(([file, changed]) => {
    const code = codeLines(file)
    const lines = changed.filter((number) => code.has(number))
    return { file, total: lines.length, missed: lines.filter((number) => !run.get(file)?.has(number)) }
  })
  .filter(({ total }) => total)

const missing = [...new Set(files.map(({ file }) => `${packageOf(file)}/coverage/lcov.info`))].filter(
  (report) => !existsSync(report),
)

if (missing.length) {
  for (const report of missing) console.error(`coverage_report_missing: ${report}`)
  console.error('Its code changed and nothing says whether a test runs it: have its tests run?')
  process.exitCode = 2
} else if (!files.length) {
  console.log('No line of code changed in the packages: nothing to cover.')
} else {
  const sum = (some) => {
    const total = some.reduce((n, file) => n + file.total, 0)
    return { total, covered: total - some.reduce((n, file) => n + file.missed.length, 0) }
  }
  const line = (some) => `${percent(some)} (${some.covered} of ${some.total})`

  for (const [name, own] of Object.entries(Object.groupBy(files, ({ file }) => packageOf(file)))) {
    console.log(`${name}: ${line(sum(own))}`)
  }
  const uncovered = files.filter(({ missed }) => missed.length)
  if (uncovered.length) console.log('\nChanged lines no test runs:')
  for (const { file, missed } of uncovered) console.log(`  ${file}: ${ranges(missed)}`)

  const all = sum(files)
  if (all.covered * 100 < all.total * THRESHOLD) {
    console.error(
      `\nchanged_lines_below_threshold: ${line(all)} of the changed lines of code are run by a test, ${THRESHOLD} % is required.`,
    )
    process.exitCode = 1
  } else {
    console.log(`\n${line(all)} of the changed lines of code are run by a test.`)
  }
}
