import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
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

test('a refusal of the old code keeps the values its sentence fills in', async () => {
  await assert.rejects(failing(new DomainError('bad_day', 'why', { day: '2026-02-31' })), (error) => {
    assert.ok(error instanceof Refusal)
    assert.deepEqual(error.values, { day: '2026-02-31' })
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

/** The files of packages/core that the entries run, whichever way they are imported. */
function behindTheEntries(): URL[] {
  const reached = new Map<string, URL>()
  const follow = (file: URL): void => {
    if (reached.has(file.href) || !existsSync(file)) return
    reached.set(file.href, file)
    for (const [, from = ''] of readFileSync(file, 'utf8').matchAll(
      /^(?:import|export)\s+(?!type\b)[^'"`;]*?from\s+'([^']+)'/gm,
    ))
      if (from.startsWith('.')) follow(new URL(from, file))
      else if (from.startsWith('@abacus/core/'))
        follow(new URL(`../../core/src/${from.slice('@abacus/core/'.length)}.ts`, import.meta.url))
  }
  for (const folder of ['gestures', 'queries'])
    for (const name of readdirSync(new URL(`./${folder}/`, import.meta.url)))
      if (!name.endsWith('.test.ts')) follow(new URL(`./${folder}/${name}`, import.meta.url))
  return [...reached.values()].filter(({ pathname }) => pathname.includes('/packages/core/'))
}

/**
 * What no entry can raise yet: `bad_count` comes from the plan of a share, and
 * the others from the gestures on assets and operations, which share a file with
 * the asset an investment plan declares.
 */
const NOT_ENTERED = [
  'amount_or_unit_price',
  'asset_has_operations',
  'asset_has_plans',
  'asset_is_quoted',
  'bad_count',
  'nature_comes_from_source',
  'needs_asset',
  'no_operations',
  'operation_not_found',
  'oversold',
  'unexpected_quantity',
]

test('every code packages/core raises behind an entry is in the register', () => {
  const raised = behindTheEntries().flatMap((file) =>
    [...readFileSync(file, 'utf8').matchAll(/new DomainError\(\s*'(\w+)'/g)].map(([, code = '']) => code),
  )
  assert.ok(raised.includes('invoice_other_client'), 'the links of a movement were not read')
  const registered: readonly string[] = REFUSAL_CODES
  const missing = new Set(raised.filter((code) => !registered.includes(code)))
  assert.deepEqual([...missing].sort(), NOT_ENTERED)
})
