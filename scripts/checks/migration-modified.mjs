// Refuses a change to a migration that main already holds.
//
// The runner applies a file once, by its name, and never reads it again: once
// a migration has run in production, editing it changes the databases created
// afterwards and not the existing one. Removing it does the same, and renaming
// it makes the runner apply it twice. A mistake is corrected by the next one.
//
// Compared with the point where the branch left main, so what main received
// since is not held against the branch. A migration the branch adds may change
// until it is merged.
//
// Refused: migration_modified.
//
// Usage: node scripts/checks/migration-modified.mjs

import { execFileSync } from 'node:child_process'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const lines = (text) => text.split('\n').filter(Boolean)
const MIGRATIONS = 'migrations/*.sql'

const base = git('merge-base', 'origin/main', 'HEAD')
const onMain = lines(git('ls-tree', '-r', '--name-only', base, '--', 'migrations')).filter((file) =>
  file.endsWith('.sql'),
)
const touched = lines(git('diff', '--name-only', '--no-renames', '--diff-filter=a', base, '--', MIGRATIONS))

if (!onMain.length) {
  console.error('migration-modified: no migration on main to compare with: has the folder moved?')
  process.exitCode = 2
} else if (touched.length) {
  for (const file of touched) console.error(`migration_modified: ${file}`)
  console.error('A migration on main is final: restore it, and write what it lacks in a new one.')
  process.exitCode = 1
} else {
  console.log(`The ${onMain.length} migrations of main are unchanged.`)
}
