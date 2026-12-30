import assert from 'node:assert/strict'
import { test } from 'node:test'
import { REFUSAL_CODES, Refusal, type RefusalCode } from './refusals.ts'

test('a refusal is an error that carries its code beside its message', () => {
  for (const code of REFUSAL_CODES) {
    const refusal = new Refusal(code, 'why')
    assert.ok(refusal instanceof Error)
    assert.equal(refusal.code, code)
    assert.equal(refusal.message, 'why')
    assert.equal(refusal.name, 'Refusal')
  }
})

test('a refusal carries the values its sentence fills in, none unless it is given some', () => {
  assert.deepEqual(new Refusal('bad_day', 'why').values, {})
  assert.deepEqual(new Refusal('bad_day', 'why', { day: '2026-02-31' }).values, { day: '2026-02-31' })
})

// Checked by the compiler, never run: only a code of the registry makes a refusal.
void ((text: string) => [
  // @ts-expect-error a code nobody registered
  new Refusal('not_registered', 'why'),
  // @ts-expect-error a code only known at run time
  new Refusal(text, 'why'),
  // @ts-expect-error a refusal without a code
  new Refusal(),
  new Refusal('invalid_time_zone' satisfies RefusalCode, 'why'),
])
