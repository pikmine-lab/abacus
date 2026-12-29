import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DomainError } from '@abacus/core/domain/errors'
import { REFUSAL_CODES, Refusal } from '@abacus/platform'
import { throughLegacy } from './legacy.ts'

const failing = (error: unknown) =>
  throughLegacy(async () => {
    throw error
  })

test('what the old code answers comes through', async () => {
  assert.equal(await throughLegacy(async () => 'done'), 'done')
})

test('a refusal of the old code keeps its code and its message', async () => {
  for (const code of REFUSAL_CODES)
    await assert.rejects(failing(new DomainError(code, 'why')), (error) => {
      assert.ok(error instanceof Refusal)
      assert.deepEqual([error.code, error.message], [code, 'why'])
      return true
    })
})

test('a code the register does not have, a refusal and a crash come out as they were', async () => {
  for (const error of [
    new DomainError('not_registered', 'why'),
    new Refusal('invalid_input', 'why'),
    new TypeError('broken'),
  ])
    await assert.rejects(failing(error), (thrown) => thrown === error)
})
