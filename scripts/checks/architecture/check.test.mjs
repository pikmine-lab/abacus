import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { fakeRepository } from './fake-repository.mjs'

const CHECK = fileURLToPath(new URL('./check.mjs', import.meta.url))

/** Runs the check as the CI does, on a fake repository whose main is its only commit. */
function run(changes) {
  const root = fakeRepository(changes)
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root })
  git('init', '--quiet', '--initial-branch=main')
  git('add', '--all')
  git('commit', '--quiet', '--message=base')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  const { status, stderr } = spawnSync(process.execPath, [CHECK, root], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_BASE_REF: '' },
  })
  return { status, stderr }
}

test('a clean repository passes in silence', () => {
  assert.deepEqual(run(), { status: 0, stderr: '' })
})

test('each check runs, and what it finds fails the command with its code, its place and its remedy', () => {
  const { status, stderr } = run({
    'packages/ledger/src/balance.ts': "import '@abacus/identity'\n",
    'packages/identity/src/read.ts': 'export const x = (tx) => tx`select * from user_preference`\n',
    'packages/core/src/services/accounts.ts': 'export const x = (tx) => tx`select * from user_preference`\n',
    'packages/kernel/src/index.ts': "fetch('https://example.com')\n",
    'packages/application/src/index.ts': 'export const owed = { amount: "1", currency: "EUR" }\n',
    'packages/core/test/ledger.ts': 'export const x = (tx) => tx`select * from share_refund`\n',
    'apps/mcp/src/main.ts':
      "import { owed } from '@abacus/application'\nexport const x = Number(owed.amount) * 2\n",
  })
  assert.equal(status, 1)
  assert.match(stderr, /^dependency_not_in_graph: packages\/ledger\/src\/balance\.ts: .+/m)
  assert.match(stderr, /^unqualified_table: packages\/identity\/src\/read\.ts:1: .+/m)
  assert.match(stderr, /^legacy_access_not_listed: packages\/core\/src\/services\/accounts\.ts:1: .+/m)
  assert.match(stderr, /^interface_invents_data: apps\/mcp\/src\/main\.ts:2: .+/m)
  assert.match(stderr, /^outbound_call_outside_market: packages\/kernel\/src\/index\.ts:1: .+/m)
  assert.match(stderr, /^retired_view_read: packages\/core\/test\/ledger\.ts:1: .+/m)
})

test('an architecture file that cannot be read stops everything, naming it', () => {
  const { status, stderr } = run({ 'architecture/graph.json': '{ "modules": ' })
  assert.equal(status, 1)
  assert.match(stderr, /^architecture_file_unreadable: architecture\/graph\.json: /)
})
