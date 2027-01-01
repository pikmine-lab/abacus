import assert from 'node:assert/strict'
import { test } from 'node:test'
import { REFUSAL_CODES, Refusal, type RefusalCode } from '@abacus/application'
import { DomainError } from '@abacus/core/domain/errors'
import { REFUSALS } from './refusals.ts'
import { lineError, run } from './tools/shared.ts'

/** The codes of the register that have no text here: an AI would be refused without knowing what to do. */
function refusalsWithoutText(texts: Readonly<Record<string, string>>): string[] {
  return REFUSAL_CODES.filter((code) => !texts[code]?.trim())
}

test('every refusal of the register has its text', () => {
  assert.deepEqual(refusalsWithoutText(REFUSALS), [], 'refusal_without_text')
  assert.deepEqual(refusalsWithoutText({ ...REFUSALS, invalid_input: ' ' }), ['invalid_input'])
})

/** The refusals whose own message names the day to correct. */
const WITH_THEIR_DAY: readonly RefusalCode[] = ['statement_debit_ahead', 'statement_debit_before_cut_off']

test('a refusal answers with its text and its code, never the message meant for developers', async () => {
  for (const code of REFUSAL_CODES.filter((known) => !WITH_THEIR_DAY.includes(known))) {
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

test('the values of a refusal leave its text as it is', async () => {
  const reply = await run(async () => {
    throw new Refusal('bad_day', 'for developers', { day: '2026-02-31' })
  })
  assert.equal(reply.content[0]!.text, REFUSALS.bad_day)
})

test('a statement debited on a wrong day answers with the message that names the day, and its code', async () => {
  for (const code of WITH_THEIR_DAY)
    assert.deepEqual(
      await run(async () => {
        throw new Refusal(code, 'The cycle closes on 2026-10-25')
      }),
      { content: [{ type: 'text', text: 'The cycle closes on 2026-10-25' }], isError: true, _meta: { code } },
    )
})

test('a refusal of packages/core answers as before, without a code', async () => {
  const refused = (code: string) =>
    run(async () => {
      throw new DomainError(code, 'its own message')
    })
  assert.deepEqual(await refused('asset_has_plans'), {
    content: [
      {
        type: 'text',
        text: 'A scheduled placement buys this asset and keeps it, whether it still runs or was cancelled: the asset is part of its history. Cancelling the placement would not free it, so keep the asset.',
      },
    ],
    isError: true,
  })
  assert.deepEqual(await refused('without_guidance'), {
    content: [{ type: 'text', text: 'its own message' }],
    isError: true,
  })
})

test('a code of the register reads the same text when packages/core still raises it', () => {
  assert.equal(lineError(new DomainError('merge_self', 'its own message')), REFUSALS.merge_self)
})

test('a name that resolves to nothing answers with what exists, not with the text of its code', () => {
  for (const code of ['account_not_found', 'actor_unknown', 'activity_not_found', 'asset_not_found']) {
    const message = `No such thing. Existing ones: Joint, Broker (${code})`
    assert.equal(lineError(new DomainError(code, message)), message)
  }
})

test('an unexpected error is not turned into a refusal', async () => {
  await assert.rejects(
    run(async () => {
      throw new TypeError('broken')
    }),
    TypeError,
  )
})
