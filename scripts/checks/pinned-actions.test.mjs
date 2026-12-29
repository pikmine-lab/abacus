import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./pinned-actions.mjs', import.meta.url))
const COMMIT = '3d3c42e5aac5ba805825da76410c181273ba90b1'
const WORKFLOW = '.github/workflows/ci.yml'

/** Runs the check on a repository holding these files. */
function check(files) {
  const root = mkdtempSync(join(tmpdir(), 'pinned-actions-'))
  execFileSync('git', ['init', '--quiet'], { cwd: root })
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  const { status, stderr } = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' })
  rmSync(root, { recursive: true })
  return { status, errors: stderr.split('\n').filter((line) => line.startsWith('action_not_pinned')) }
}

const using = (...references) => `steps:\n${references.map((r) => `  - uses: ${r}\n`).join('')}`

test('an action named by its commit passes, with or without a comment, quoted or in a folder', () => {
  const { status, errors } = check({
    [WORKFLOW]: using(
      `actions/checkout@${COMMIT} # v7`,
      `"github/codeql-action/init@${COMMIT}"`,
      `'org/repo/.github/workflows/build.yml@${COMMIT}'`,
    ),
  })
  assert.deepEqual(errors, [])
  assert.equal(status, 0)
})

test('an action named by a tag, a branch, a short commit or nothing is refused, with its line', () => {
  for (const reference of [
    'actions/checkout@v7',
    'actions/checkout@main',
    `actions/checkout@${COMMIT.slice(0, 7)}`,
    `actions/checkout@v7 # ${COMMIT}`,
    'actions/checkout',
    '"actions/checkout@v7"',
  ]) {
    const { status, errors } = check({ [WORKFLOW]: using(`actions/setup-node@${COMMIT}`, reference) })
    assert.equal(status, 1, reference)
    assert.equal(errors.length, 1, reference)
    assert.match(errors[0], /^action_not_pinned: \.github\/workflows\/ci\.yml:3: actions\/checkout/)
  }
})

test('every way YAML writes the key is read', () => {
  for (const step of [
    '- { name: x, uses: actions/checkout@v7 }',
    '- "uses": actions/checkout@v7',
    '- uses : actions/checkout@v7',
  ])
    assert.equal(check({ [WORKFLOW]: `steps:\n  ${step}\n` }).status, 1, step)
})

test('a workflow and a composite action are both read, wherever the action is', () => {
  const files = ['.github/workflows/other.yaml', '.github/actions/setup/action.yml', 'tools/lint/action.yaml']
  const { errors } = check(
    Object.fromEntries([...files, WORKFLOW].map((file) => [file, using('actions/cache@v6')])),
  )
  assert.equal(errors.length, 4)
})

test('an action of the repository itself passes; an image passes by its digest alone', () => {
  const digest = `sha256:${'a'.repeat(64)}`
  assert.equal(check({ [WORKFLOW]: using('./.github/actions/setup', `docker://alpine@${digest}`) }).status, 0)
  assert.equal(check({ [WORKFLOW]: using('docker://alpine:3.22') }).status, 1)
})

test('a comment naming an action is not one', () => {
  assert.equal(check({ [WORKFLOW]: `# uses: actions/checkout@v7\n${using(`a/b@${COMMIT}`)}` }).status, 0)
})

test('a check that finds no action to read fails', () => {
  assert.equal(check({ [WORKFLOW]: 'on: push\n' }).status, 2)
})
