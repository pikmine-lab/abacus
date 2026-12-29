import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gestures, informations } from '../inventory/index.ts'
import { type Served, servedEntries, servingProblems } from './entries.ts'

const inventory = {
  gestures: { 'auth.sign-in': {}, 'movement.declare': {}, 'preferences.reading': {} },
  informations: { movements: {}, preferences: {} },
}

const served: Served = {
  application: [
    { entryName: 'preferences.reading', kind: 'gesture' },
    { entryName: 'preferences', kind: 'query' },
  ],
  legacy: ['movement.declare', 'movements'],
  auth: ['auth.sign-in'],
}

test('an inventory whose every entry is served once passes', () => {
  assert.deepEqual(servingProblems(inventory, served), [])
})

test('an entry of the application layer the inventory does not know is refused with entry_without_inventory', () => {
  const application = [
    ...served.application,
    { entryName: 'preferences.time-zone', kind: 'gesture' } as const,
  ]
  const problems = servingProblems(inventory, { ...served, application })
  assert.equal(problems.length, 1)
  assert.match(problems[0] ?? '', /^entry_without_inventory gesture preferences\.time-zone: /)
})

test('a gesture filed among the informations, or a query among the gestures, is refused', () => {
  const swapped: Served['application'] = [
    { entryName: 'preferences.reading', kind: 'query' },
    { entryName: 'preferences', kind: 'gesture' },
  ]
  const problems = servingProblems(inventory, { ...served, application: swapped })
  assert.deepEqual(
    problems.map((problem) => problem.split(':')[0]),
    [
      'entry_without_inventory information preferences.reading',
      'entry_without_inventory gesture preferences',
    ],
  )
})

test('an entry of the inventory that nothing serves is refused with entry_without_inventory', () => {
  const problems = servingProblems(inventory, { ...served, legacy: ['movements'] })
  assert.equal(problems.length, 1)
  assert.match(problems[0] ?? '', /^entry_without_inventory movement\.declare: /)
})

test('an entry served twice is refused: once migrated, it leaves the list of packages/core', () => {
  const problems = servingProblems(inventory, {
    ...served,
    legacy: [...served.legacy, 'preferences.reading'],
  })
  assert.equal(problems.length, 1)
  assert.match(
    problems[0] ?? '',
    /^entry_without_inventory preferences\.reading: .*architecture\/legacy\.json/,
  )
})

test('a line of the lists that names nothing of the inventory is refused', () => {
  const legacy = [...served.legacy, 'movement.archive']
  const auth = [...served.auth, 'auth.magic-link']
  assert.deepEqual(
    servingProblems(inventory, { ...served, legacy, auth }).map((problem) => problem.split(':')[0]),
    ['entry_without_inventory movement.archive', 'entry_without_inventory auth.magic-link'],
  )
})

test('every entry of the inventory is served by the application layer, packages/core or the authentication', () => {
  assert.deepEqual(servingProblems({ gestures, informations }, servedEntries()), [])
})
