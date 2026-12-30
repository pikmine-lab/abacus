import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import { GET } from '../app/api/health/route.ts'
import { catchUp } from './startup.ts'

/** What the page answers to anyone. */
const health = async () => {
  const response = GET()
  return [response.status, await response.text()]
}

/** Lets what follows a promise already settled run. */
const settle = () => new Promise((resolve) => setImmediate(resolve))

/** A run that fails `failures` times, then succeeds. */
function failing(failures: number) {
  return mock.fn(async () => {
    if (work.mock.callCount() < failures)
      throw Object.assign(new Error('value 654.32 out of range'), { code: '22003', detail: '654.32' })
  })
}
let work: ReturnType<typeof failing>

const logged: unknown[] = []

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout'] })
  mock.method(process.stderr, 'write', (line: string) => logged.push(JSON.parse(line)))
})
afterEach(() => {
  mock.timers.reset()
  mock.restoreAll()
  logged.length = 0
})

test('the web is not ready before it has caught up, nor while that keeps failing', async () => {
  assert.deepEqual(await health(), [503, ''])

  work = failing(Number.POSITIVE_INFINITY)
  void catchUp(work)
  for (let attempt = 0; attempt < 10; attempt++) {
    await settle()
    assert.deepEqual(await health(), [503, ''])
    mock.timers.tick(60_000)
  }

  assert.equal(work.mock.callCount(), 4)
  // The code of the error alone: its message may quote what a row holds.
  assert.deepEqual(logged, Array(4).fill({ event: 'cash_entries_not_caught_up', code: '22003' }))
})

test('the web is ready as soon as an attempt succeeds, and tries no more', async () => {
  work = failing(2)
  void catchUp(work)
  for (let attempt = 0; attempt < 10; attempt++) {
    await settle()
    mock.timers.tick(60_000)
  }

  assert.deepEqual(await health(), [200, ''])
  assert.equal(work.mock.callCount(), 3)
  assert.equal(logged.length, 2)
})
