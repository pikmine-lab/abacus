import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./tsconfig.mjs', import.meta.url))
const base = fileURLToPath(new URL('../../tsconfig.base.json', import.meta.url))

/** Runs the check on a repository holding the real base configuration and these projects. */
function check(projects, { loose = [], without = [], withBase = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tsconfig-'))
  const write = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content))
  }
  execFileSync('git', ['init', '--quiet'], { cwd: root })
  if (withBase) cpSync(base, join(root, 'tsconfig.base.json'))
  write('index.ts', 'export {}')
  write('architecture/legacy.json', { looseTsconfigs: loose, withoutTsconfig: without })
  for (const [path, content] of Object.entries(projects)) {
    write(path, content)
    write(join(dirname(path), 'src/index.ts'), 'export {}')
  }
  const { status, stdout, stderr } = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' })
  rmSync(root, { recursive: true })
  return { status, stdout, errors: stderr.split('\n').filter((line) => line.startsWith('tsconfig_weakened')) }
}

const extending = (compilerOptions = {}) => ({
  extends: '../../tsconfig.base.json',
  compilerOptions,
  include: ['**/*.ts'],
})
const LEDGER = 'packages/ledger/tsconfig.json'

test('a project that extends the base passes, whatever else it sets', () => {
  const { status, stdout, errors } = check({
    [LEDGER]: `{
      // A comment, and a trailing comma.
      "extends": "../../tsconfig.base.json",
      "compilerOptions": { "lib": ["dom", "esnext"], "strict": true, },
    }`,
  })
  assert.deepEqual(errors, [])
  assert.equal(status, 0)
  assert.match(stdout, /1 projects checked, 0 of them loose/)
})

test('a project that turns off any of the five options is refused, naming the option', () => {
  for (const option of [
    'strict',
    'noUncheckedIndexedAccess',
    'exactOptionalPropertyTypes',
    'noImplicitOverride',
    'noFallthroughCasesInSwitch',
  ]) {
    const { status, errors } = check({ [LEDGER]: extending({ [option]: false }) })
    assert.equal(status, 1)
    assert.deepEqual(errors, [`tsconfig_weakened: ${LEDGER}: ${option} is off`])
  }
})

test('a project that keeps `strict` and turns off one of the checks it stands for is refused', () => {
  const { errors } = check({ [LEDGER]: extending({ strictNullChecks: false, noImplicitAny: false }) })
  assert.deepEqual(errors, [
    `tsconfig_weakened: ${LEDGER}: noImplicitAny is off`,
    `tsconfig_weakened: ${LEDGER}: strictNullChecks is off`,
  ])
})

test('a project that does not extend the base is refused, even with every option written in it', () => {
  const { status, errors } = check({
    [LEDGER]: {
      compilerOptions: {
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        noImplicitOverride: true,
        noFallthroughCasesInSwitch: true,
      },
    },
  })
  assert.equal(status, 1)
  assert.deepEqual(errors, [`tsconfig_weakened: ${LEDGER}: it does not extend tsconfig.base.json`])
})

test('what a project inherits counts as its own: extending a loose project is refused', () => {
  const { errors } = check(
    {
      'packages/former/tsconfig.json': extending({ noImplicitOverride: false }),
      [LEDGER]: { extends: ['../former/tsconfig.json'] },
    },
    { loose: ['packages/former/tsconfig.json'] },
  )
  assert.deepEqual(errors, [`tsconfig_weakened: ${LEDGER}: noImplicitOverride is off`])
})

test('a project listed as loose may turn off the four recent options, not `strict` nor the base', () => {
  const recent = {
    noUncheckedIndexedAccess: false,
    exactOptionalPropertyTypes: false,
    noImplicitOverride: false,
    noFallthroughCasesInSwitch: false,
  }
  assert.deepEqual(check({ [LEDGER]: extending(recent) }, { loose: [LEDGER] }).errors, [])
  assert.deepEqual(check({ [LEDGER]: extending({ strict: false }) }, { loose: [LEDGER] }).errors, [
    `tsconfig_weakened: ${LEDGER}: strict is off`,
  ])
  assert.deepEqual(check({ [LEDGER]: { compilerOptions: { strict: true } } }, { loose: [LEDGER] }).errors, [
    `tsconfig_weakened: ${LEDGER}: it does not extend tsconfig.base.json`,
  ])
})

test('a package or an application without a tsconfig of its own is refused, unless it is listed', () => {
  const projects = {
    [LEDGER]: extending(),
    'packages/ledger/package.json': {},
    'packages/former/package.json': {},
    'apps/phone/package.json': {},
  }
  const { status, errors } = check(projects)
  assert.equal(status, 1)
  assert.deepEqual(errors, [
    'tsconfig_weakened: apps/phone: it has no tsconfig.json of its own',
    'tsconfig_weakened: packages/former: it has no tsconfig.json of its own',
  ])
  assert.deepEqual(check(projects, { without: ['packages/former'] }).errors, [
    'tsconfig_weakened: apps/phone: it has no tsconfig.json of its own',
  ])
})

test('a base that loses an option is refused', () => {
  const { status, errors } = check({
    'tsconfig.base.json': { compilerOptions: { strict: true } },
    [LEDGER]: extending(),
  })
  assert.equal(status, 1)
  assert.ok(errors.includes('tsconfig_weakened: tsconfig.base.json: noImplicitOverride is off'), errors)
})

test('a check that finds no project, or no base, fails', () => {
  assert.notEqual(check({}).status, 0)
  assert.notEqual(check({ [LEDGER]: extending() }, { withBase: false }).status, 0)
})
