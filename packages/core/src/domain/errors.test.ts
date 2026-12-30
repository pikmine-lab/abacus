import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Refusal } from '@abacus/platform'
import { DomainError, throughModule } from './errors.ts'

const failing = (error: unknown) =>
  throughModule(async () => {
    throw error
  })

test('what a module answers comes through', async () => {
  assert.equal(await throughModule(async () => 'done'), 'done')
})

test('a refusal of a module keeps its code and its message', async () => {
  await assert.rejects(failing(new Refusal('no_exchange_rate', 'why')), (error) => {
    assert.ok(error instanceof DomainError)
    assert.deepEqual([error.code, error.message], ['no_exchange_rate', 'why'])
    return true
  })
})

test('a refusal of a module keeps the values its sentence fills in', async () => {
  await assert.rejects(failing(new Refusal('bad_day', 'why', { day: '2026-02-31' })), (error) => {
    assert.ok(error instanceof DomainError)
    assert.deepEqual(error.values, { day: '2026-02-31' })
    return true
  })
})

test('a refusal of the old code and a crash come out as they were', async () => {
  for (const error of [new DomainError('no_gap', 'why'), new TypeError('broken')])
    await assert.rejects(failing(error), (thrown) => thrown === error)
})
