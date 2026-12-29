import assert from 'node:assert/strict'
import { test } from 'node:test'
import { REFUSAL_CODES, Refusal } from '@abacus/application'
import { DomainError } from '@abacus/core/domain/errors'
import { REFUSALS } from './refusals.ts'
import { run } from './tools/shared.ts'

/** The codes of the register that have no text here: an AI would be refused without knowing what to do. */
function refusalsWithoutText(texts: Readonly<Record<string, string>>): string[] {
  return REFUSAL_CODES.filter((code) => !texts[code]?.trim())
}

test('every refusal of the register has its text', () => {
  assert.deepEqual(refusalsWithoutText(REFUSALS), [], 'refusal_without_text')
  assert.deepEqual(refusalsWithoutText({ ...REFUSALS, invalid_input: ' ' }), ['invalid_input'])
})

test('a refusal answers with its text and its code, never the message meant for developers', async () => {
  for (const code of REFUSAL_CODES) {
    const reply = await run(async () => {
      throw new Refusal(code, 'for developers')
    })
    assert.deepEqual(reply, {
      content: [{ type: 'text', text: REFUSALS[code] }],
      isError: true,
      _meta: { code },
    })
  }
})

test('a refusal of packages/core answers as before, without a code', async () => {
  const refused = (code: string) =>
    run(async () => {
      throw new DomainError(code, 'its own message')
    })
  assert.deepEqual(await refused('merge_self'), {
    content: [{ type: 'text', text: 'An actor cannot be merged into itself.' }],
    isError: true,
  })
  assert.deepEqual(await refused('without_guidance'), {
    content: [{ type: 'text', text: 'its own message' }],
    isError: true,
  })
})

test('an unexpected error is not turned into a refusal', async () => {
  await assert.rejects(
    run(async () => {
      throw new TypeError('broken')
    }),
    TypeError,
  )
})
