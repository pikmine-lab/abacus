import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./migration-modified.mjs', import.meta.url))

/** A repository whose main holds two migrations, on a branch cut from it. */
function repository({ migrations = ['0001_accounts.sql', '0002_movements.sql'] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'migrations-'))
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.test', ...args], {
      cwd: root,
      stdio: 'pipe',
    })
  const commit = () => {
    git('add', '--all')
    git('commit', '--quiet', '--allow-empty', '--message', 'x')
  }
  git('init', '--quiet', '--initial-branch=main')
  mkdirSync(join(root, 'migrations'))
  for (const name of migrations) writeFileSync(join(root, 'migrations', name), `-- ${name}\n`)
  commit()
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('switch', '--quiet', '--create', 'branch')
  return { root, commit, path: (name) => join(root, 'migrations', name) }
}

const check = (cwd) => spawnSync(process.execPath, [script], { cwd, encoding: 'utf8' })

test('a migration already on main that changes is refused, naming it', () => {
  const { root, commit, path } = repository()
  writeFileSync(path('0001_accounts.sql'), '-- corrected\n')
  commit()
  const { status, stderr } = check(root)
  assert.equal(status, 1)
  assert.match(stderr, /^migration_modified: migrations\/0001_accounts\.sql/m)
  assert.doesNotMatch(stderr, /0002_movements/)
})

test('one removed or renamed is refused too: a new database would not get it, or an old one would twice', () => {
  const removed = repository()
  rmSync(removed.path('0002_movements.sql'))
  removed.commit()
  assert.match(check(removed.root).stderr, /^migration_modified: migrations\/0002_movements\.sql/m)

  const renamed = repository()
  renameSync(renamed.path('0002_movements.sql'), renamed.path('0003_movements.sql'))
  renamed.commit()
  assert.match(check(renamed.root).stderr, /^migration_modified: migrations\/0002_movements\.sql/m)
})

test('a migration the branch adds passes, and may still change before it reaches main', () => {
  const { root, commit, path } = repository()
  writeFileSync(path('0003_identity.sql'), '-- first\n')
  commit()
  writeFileSync(path('0003_identity.sql'), '-- second\n')
  commit()
  const { status, stdout, stderr } = check(root)
  assert.equal(status, 0, stderr)
  assert.match(stdout, /2 migrations/)
})

test('a change main received after the branch was cut is not the branch’s', () => {
  const { root, commit, path } = repository()
  execFileSync('git', ['switch', '--quiet', 'main'], { cwd: root })
  writeFileSync(path('0003_other_branch.sql'), '-- merged meanwhile\n')
  commit()
  execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'main'], { cwd: root })
  execFileSync('git', ['switch', '--quiet', 'branch'], { cwd: root })
  assert.equal(check(root).status, 0)
})

test('a check that finds no migration to compare fails: none on main, or main unknown', () => {
  const empty = check(repository({ migrations: [] }).root)
  assert.notEqual(empty.status, 0)
  assert.match(empty.stderr, /no migration on main/)

  const { root } = repository()
  execFileSync('git', ['update-ref', '-d', 'refs/remotes/origin/main'], { cwd: root })
  assert.notEqual(check(root).status, 0)
})
