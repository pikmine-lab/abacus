import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codes, fakeRepository } from './fake-repository.mjs'
import { checkModuleSql } from './module-sql.mjs'

const query = (sql) => `export const read = (tx) => tx\`${sql}\`\n`
const found = (changes) => codes(checkModuleSql(fakeRepository(changes)))

test('modules that name their own tables, and an application layer without SQL, pass', () => {
  assert.deepEqual(found(), [])
})

test('a table of another schema is refused, read or written, even with an arrow in the graph', () => {
  for (const sql of [
    'select * from ledger.account',
    'insert into ledger.account values (1)',
    'select 1 from commitments.commitment c join ledger.account a on true',
    'select * from public.movement',
  ])
    assert.deepEqual(
      found({ 'packages/commitments/src/read.ts': query(sql) }),
      ['cross_module_table_access packages/commitments/src/read.ts'],
      sql,
    )
})

test('a table without its schema is refused, and so is one named by an expression', () => {
  for (const sql of ['select * from user_preference', `select * from ${'$'}{table}`])
    assert.deepEqual(
      found({ 'packages/identity/src/read.ts': query(sql) }),
      ['unqualified_table packages/identity/src/read.ts'],
      sql,
    )
})

test('the refusals name the table, its line and what to write instead', () => {
  const root = fakeRepository({
    'packages/identity/src/read.ts': `\n${query('select * from user_preference, ledger.account')}`,
  })
  const [bare, foreign] = checkModuleSql(root)
  assert.equal(bare.line, 2)
  assert.match(bare.message, /identity\.user_preference/)
  assert.match(foreign.message, /ledger\.account/)
  assert.match(foreign.message, /@abacus\/ledger/)
})

test('SQL in the application layer is refused, whatever table it names', () => {
  assert.deepEqual(found({ 'packages/application/src/gestures/x.ts': query('select 1') }), [
    'logic_in_application packages/application/src/gestures/x.ts',
  ])
})

test('test files are left out', () => {
  assert.deepEqual(
    found({
      'packages/identity/src/read.test.ts': query('truncate user_preference'),
      'packages/application/src/entry.test.ts': query('select 1'),
    }),
    [],
  )
})

test('no module or no application layer to read is refused', () => {
  const none = { 'packages/application/src/index.ts': null }
  assert.deepEqual(found(none), ['nothing_to_check packages/application/src'])
  assert.deepEqual(
    found({
      'packages/ledger/src/index.ts': null,
      'packages/ledger/src/balance.ts': null,
      'packages/identity/src/index.ts': null,
      'packages/identity/src/vocabulary.ts': null,
      'packages/identity/src/preferences.ts': null,
      'packages/commitments/src/index.ts': null,
    }),
    ['nothing_to_check packages'],
  )
})
