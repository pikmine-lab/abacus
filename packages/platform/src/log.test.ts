import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { type LogIds, logEvent } from './log.ts'

/** What `run` writes on stderr. */
function written(run: () => void): string {
  const write = mock.method(process.stderr, 'write', () => true)
  try {
    run()
    return write.mock.calls.map(({ arguments: [chunk] }) => String(chunk)).join('')
  } finally {
    write.mock.restore()
  }
}

test('an event is one line of JSON, with the identifiers given', () => {
  const line = written(() => logEvent('entry_failed', { entry: 'set-language', userId: 'user\n1' }))
  assert.match(line, /^[^\n]+\n$/)
  assert.deepEqual(JSON.parse(line), { event: 'entry_failed', userId: 'user\n1', entry: 'set-language' })
})

test('a field that is not an identifier is left out, even where the compiler lets it through', () => {
  // An object built beforehand escapes the check on unknown fields.
  const row = { userId: 'user-1', label: 'Groceries', amount: '12.50' }
  const line = written(() => logEvent('entry_failed', row))
  assert.deepEqual(JSON.parse(line), { event: 'entry_failed', userId: 'user-1' })
})

// Checked by the compiler, never run: the log takes identifiers, and nothing a person entered.
void (() => [
  // @ts-expect-error an amount is not an identifier
  logEvent('entry_failed', { userId: 'user-1', amount: '12.50' }),
  // @ts-expect-error nor is a label
  { label: 'Groceries' } satisfies LogIds,
])
