// What the lint of the repository refuses beyond the recommended rules, played
// with the repository's own biome.json and `lint` script on a throwaway tree.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

/** Runs `nr lint` on a tree holding these files, and tells what it says of each. */
function lint(files) {
  const tree = mkdtempSync(join(tmpdir(), 'lint-'))
  for (const path of ['biome.json', '.gitignore', 'lint/clock.grit'])
    cpSync(join(root, path), join(tree, path))
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(tree, path)), { recursive: true })
    writeFileSync(join(tree, path), `${source}\n`)
  }
  const [command, ...args] = scripts.lint.split(' ')
  const run = spawnSync(join(root, 'node_modules/.bin', command), [...args, '--reporter=github'], {
    cwd: tree,
    encoding: 'utf8',
  })
  return { passes: run.status === 0, output: run.stdout + run.stderr }
}

/** The files the clock rule refuses, among those given. */
function clockRefusals(files) {
  const { passes, output } = lint(files)
  const refused = Object.keys(files).filter((path) =>
    output
      .split('\n')
      .some((line) => line.includes(`file=${path},`) && line.includes('clock_outside_platform')),
  )
  assert.equal(passes, refused.length === 0, output)
  return refused
}

test('reading the clock outside the platform is refused, however it is read', () => {
  const readings = {
    'packages/ledger/src/new-date.ts': 'export const x = new Date()',
    'packages/ledger/src/date-now.ts': 'export const x = Date.now()',
    'packages/ledger/src/date-now-passed.ts': 'export const x = [1].map(Date.now)',
    'packages/ledger/src/date-called.ts': 'export const x = Date()',
    'packages/ledger/src/temporal.ts': 'export const x = Temporal.Now.instant()',
  }
  assert.deepEqual(clockRefusals(readings), Object.keys(readings))
})

test('a date built from a value is not a reading of the clock', () => {
  assert.deepEqual(
    clockRefusals({
      'packages/ledger/src/dates.ts':
        "export const x = [new Date(0), new Date(2026, 9, 31), Date.parse('2026-10-31')]",
    }),
    [],
  )
})

test('every package and both interfaces are held to it, the platform included', () => {
  const reading = 'export const x = Date.now()'
  const paths = [
    'apps/mcp/src/tools/activity.ts',
    'apps/mcp/src/tools/cards.ts',
    'apps/web/src/app/consent/page.tsx',
    'apps/web/src/app/page.tsx',
    'apps/web/src/components/forms.tsx',
    'packages/application/src/context.ts',
    'packages/platform/src/log.ts',
    'provision/src/provision.ts',
  ]
  assert.deepEqual(clockRefusals(Object.fromEntries(paths.map((path) => [path, reading]))), paths)
})

test('the platform clock, the tests, the drivers and the former core may read it', () => {
  const reading = 'export const x = Date.now()'
  const paths = [
    'apps/web/driver/index.ts',
    'packages/core/src/services/investments.ts',
    'packages/core/test/market.test.ts',
    'packages/ledger/src/accounts.test.ts',
    'packages/platform/src/clock.ts',
    'packages/test-harness/src/market.ts',
    'packages/use-cases/src/environment/index.ts',
  ]
  assert.deepEqual(clockRefusals(Object.fromEntries(paths.map((path) => [path, reading]))), [])
})

test('`any` is an error', () => {
  const { passes, output } = lint({ 'packages/ledger/src/x.ts': 'export const x: any = 1' })
  assert.equal(passes, false)
  assert.match(output, /^::error .*noExplicitAny/m)
})

test('a warning fails the lint', () => {
  const { passes, output } = lint({ 'packages/ledger/src/x.ts': 'const unused = 1\n\nexport {}' })
  assert.equal(passes, false)
  assert.match(output, /^::warning .*noUnusedVariables/m)
  assert.doesNotMatch(output, /^::error/m)
})
