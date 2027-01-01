import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const ROWS = 1_000_000

/** A version of abacus reduced to what a task of `read.mjs` loads, which answers with that many rows. */
function versionSaying(rows) {
  const folder = mkdtempSync(join(tmpdir(), 'rehearse-migration-read-'))
  const source = join(folder, 'packages/platform/src')
  mkdirSync(source, { recursive: true })
  writeFileSync(
    join(source, 'migrate.ts'),
    `export const migrate = async () => Array.from({ length: ${rows} }, (_, i) => 'row ' + i)`,
  )
  writeFileSync(join(source, 'database.ts'), 'export const closeDb = async () => {}')
  return folder
}

test('an answer as long as years of prices arrives whole', async () => {
  const folder = versionSaying(ROWS)
  try {
    const child = fork(join(import.meta.dirname, 'read.mjs'), [folder, 'migrate'], {
      serialization: 'advanced',
    })
    const closed = once(child, 'close')
    let said
    child.once('message', (message) => {
      said = message
    })
    child.send(null)
    await closed
    assert.equal(said?.result?.applied.length, ROWS)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})
