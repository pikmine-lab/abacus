import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./changed-lines-coverage.mjs', import.meta.url))

const LEDGER = 'packages/ledger/src/movements.ts'
const LEDGER_REPORT = 'packages/ledger/coverage/lcov.info'

/** `count` lines of code, each different from the others. */
const code = (count, name = 'line') =>
  Array.from({ length: count }, (_, i) => `export const ${name}${i + 1} = ${i + 1}\n`).join('')

/** The report of one package: for each file, how many times each of its lines ran. */
const report = (files) =>
  Object.entries(files)
    .map(([file, runs]) =>
      ['TN:', `SF:${file}`, ...runs.map((n, i) => `DA:${i + 1},${n}`), 'end_of_record', ''].join('\n'),
    )
    .join('')

/** `covered` lines that ran, then `missed` lines that did not. */
const ran = (covered, missed = 0) => [...Array(covered).fill(1), ...Array(missed).fill(0)]

/**
 * Runs the check on a branch cut from main. `main` and `branch` map a path to its
 * content, null to remove it; `reports` are what the tests left, ignored by git.
 */
function check({ main = {}, branch = {}, reports = {}, base = 'origin/main' }) {
  const root = mkdtempSync(join(tmpdir(), 'coverage-'))
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.test', ...args], {
      cwd: root,
      stdio: 'pipe',
    })
  const write = (files) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      if (content === null) rmSync(join(root, path))
      else writeFileSync(join(root, path), content)
    }
  }
  const commit = (files) => {
    write(files)
    git('add', '--all')
    git('commit', '--quiet', '--message', 'x')
  }
  git('init', '--quiet', '--initial-branch=main')
  commit({ '.gitignore': 'coverage\n', ...main })
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('switch', '--quiet', '--create', 'branch')
  commit({ 'README.md': 'The branch.\n', ...branch })
  write(reports)
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, '--base', base], {
    cwd: root,
    encoding: 'utf8',
  })
  rmSync(root, { recursive: true })
  return { status, stdout, stderr }
}

test('80 % of the changed lines covered passes, 79.9 % is refused', () => {
  const branch = { [LEDGER]: code(1000) }

  const enough = check({
    branch,
    reports: { [LEDGER_REPORT]: report({ 'src/movements.ts': ran(800, 200) }) },
  })
  assert.equal(enough.status, 0, enough.stderr)
  assert.match(enough.stdout, /80\.0 %.*800 of 1000/)

  const short = check({ branch, reports: { [LEDGER_REPORT]: report({ 'src/movements.ts': ran(799, 201) }) } })
  assert.equal(short.status, 1)
  assert.match(short.stderr, /^changed_lines_below_threshold: 79\.9 %.*799 of 1000/m)
})

test('a percentage just under the threshold is not rounded up to it', () => {
  const { status, stderr } = check({
    branch: { [LEDGER]: code(10000) },
    reports: { [LEDGER_REPORT]: report({ 'src/movements.ts': ran(7999, 2001) }) },
  })
  assert.equal(status, 1)
  assert.match(stderr, /changed_lines_below_threshold: 79\.9 %/)
})

test('a refusal says where the uncovered lines are', () => {
  const { stdout } = check({
    branch: { [LEDGER]: code(6) },
    reports: { [LEDGER_REPORT]: report({ 'src/movements.ts': [1, 0, 0, 1, 1, 0] }) },
  })
  assert.match(stdout, /packages\/ledger\/src\/movements\.ts: 2-3, 6/)
})

test('a file no test loads counts for zero, whether the reports list it or not', () => {
  const branch = { [LEDGER]: code(4), 'packages/ledger/src/forgotten.ts': code(6, 'forgotten') }

  const listed = check({
    branch,
    reports: { [LEDGER_REPORT]: report({ 'src/movements.ts': ran(4), 'src/forgotten.ts': ran(0, 6) }) },
  })
  assert.match(listed.stderr, /changed_lines_below_threshold: 40\.0 %.*4 of 10/)

  const absent = check({ branch, reports: { [LEDGER_REPORT]: report({ 'src/movements.ts': ran(4) }) } })
  assert.match(absent.stderr, /changed_lines_below_threshold: 40\.0 %.*4 of 10/)
})

test('a line another package runs is covered, whichever report comes first', () => {
  const branch = { [LEDGER]: code(4) }
  const own = report({ 'src/movements.ts': [1, 1, 0, 0] })
  const other = report({ '../ledger/src/movements.ts': [0, 0, 1, 1] })
  for (const neighbour of ['application', 'zebra']) {
    const { status, stdout, stderr } = check({
      branch,
      reports: { [LEDGER_REPORT]: own, [`packages/${neighbour}/coverage/lcov.info`]: other },
    })
    assert.equal(status, 0, stderr)
    assert.match(stdout, /100\.0 %.*4 of 4/)
  }
})

test('only the lines the branch changed count, not the rest of the file', () => {
  const before = code(10)
  const { status, stdout, stderr } = check({
    main: { [LEDGER]: before },
    branch: { [LEDGER]: before.replace('line5 = 5', 'line5 = 50') },
    reports: { [LEDGER_REPORT]: report({ 'src/movements.ts': [0, 0, 0, 0, 1, 0, 0, 0, 0, 0] }) },
  })
  assert.equal(status, 0, stderr)
  assert.match(stdout, /1 of 1/)
})

test('comments, blank lines and types are not code, though the reports count them', () => {
  const lines = [
    '// A comment.', // 1
    '',
    '/**',
    ' * A longer one.',
    ' */',
    "import type { Money } from '@abacus/kernel'",
    'export interface Movement {',
    '  amount: Money // what it moved',
    '}',
    'export type Sign = 1 | -1',
    'export const sign: Sign = 1', // 11
  ]
  const { stderr } = check({
    branch: { [LEDGER]: `${lines.join('\n')}\n` },
    reports: { [LEDGER_REPORT]: report({ 'src/movements.ts': ran(0, lines.length) }) },
  })
  assert.match(stderr, /changed_lines_below_threshold: 0\.0 %.*0 of 1\b/)
})

test('a file moved as is does not count, even when its old path re-exports the new one', () => {
  const moved = code(50)
  const to = 'packages/platform/src/database.ts'
  const { status, stdout, stderr } = check({
    main: { [LEDGER]: moved },
    branch: {
      [LEDGER]: "export * from '@abacus/platform'\n",
      [to]: moved.replace('line9 = 9', 'line9 = 90'),
    },
    reports: {
      [LEDGER_REPORT]: report({ 'src/movements.ts': ran(1) }),
      'packages/platform/coverage/lcov.info': report({
        'src/database.ts': [...ran(0, 8), 1, ...ran(0, 41)],
      }),
    },
  })
  assert.equal(status, 0, stderr)
  assert.match(stdout, /2 of 2/)
})

test('what runs no product code of a package is not measured: tests, drivers, applications, the use cases', () => {
  const { status, stdout, stderr } = check({
    branch: {
      'packages/ledger/src/movements.test.ts': code(9),
      'packages/ledger/test/helpers.ts': code(9),
      'packages/ledger/driver/accounts.ts': code(9),
      'packages/use-cases/src/world.ts': code(9),
      'packages/use-case-language/src/index.ts': code(9),
      'apps/web/src/lib/actions.ts': code(9),
    },
  })
  assert.equal(status, 0, stderr)
  assert.match(stdout, /no line of code changed/i)
})

test('a package whose code changed without a report fails: nothing says its lines ran', () => {
  const { status, stderr } = check({
    branch: { [LEDGER]: code(4), 'packages/market/src/prices.ts': code(4) },
    reports: { [LEDGER_REPORT]: report({ 'src/movements.ts': ran(4) }) },
  })
  assert.notEqual(status, 0)
  assert.match(stderr, /^coverage_report_missing: packages\/market\/coverage\/lcov\.info/m)
  assert.doesNotMatch(stderr, /packages\/ledger/)
})

test('an unknown base fails instead of comparing with nothing', () => {
  const { status, stderr } = check({ base: 'origin/nowhere' })
  assert.notEqual(status, 0)
  assert.match(stderr, /origin\/nowhere/)
})
