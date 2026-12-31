import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codes, fakeRepository } from './fake-repository.mjs'
import { checkRetiredViews } from './retired-views.mjs'

const found = (changes) => codes(checkRetiredViews(fakeRepository(changes)))

test('a repository that names none of the views passes', () => {
  assert.deepEqual(found(), [])
})

test('each of the six views is refused, with the line that names it', () => {
  for (const view of [
    'share_refund',
    'reserve_draw',
    'expense_refund',
    'reserve_release',
    'commitment_reserve',
    'financing_coverage',
  ]) {
    const file = 'packages/recoveries/src/net.ts'
    const root = fakeRepository({
      [file]: `const one = 1\nconst read = (tx) => tx\`select * from ${view}\`\n`,
    })
    const [finding, ...others] = checkRetiredViews(root)
    assert.deepEqual([finding.code, finding.file, finding.line, others], ['retired_view_read', file, 2, []])
    assert.match(finding.message, new RegExp(`^names ${view}, .*@abacus/recoveries`))
  }
})

test('a test, a driver, a test tool or a file of SQL that names one is refused like the rest', () => {
  for (const file of [
    'packages/application/src/queries/movements.test.ts',
    'packages/core/test/ledger.ts',
    'packages/application/driver/advances.ts',
    'packages/data-seed/src/demo.sql',
    'apps/web/src/app/page.tsx',
    'apps/mcp/driver/ledger.ts',
  ])
    assert.deepEqual(found({ [file]: 'select 1 from public.expense_refund' }), [`retired_view_read ${file}`])
})

test('only the tests that hold the views, named one by one, may read them', () => {
  const reads = 'select 1 from share_refund'
  assert.deepEqual(
    found({
      'packages/recoveries/src/net.views.test.ts': reads,
      'packages/recoveries/src/reading.views.test.ts': reads,
      'packages/recoveries/src/migration.test.ts': reads,
      'packages/commitments/src/migration.test.ts': reads,
      'packages/ledger/src/migration.test.ts': reads,
      'packages/recoveries/src/shares.views.test.ts': reads,
    }),
    [
      'retired_view_read packages/ledger/src/migration.test.ts',
      'retired_view_read packages/recoveries/src/shares.views.test.ts',
    ],
  )
})

test('a longer name, and what is installed or generated, are left alone', () => {
  assert.deepEqual(
    found({
      'packages/recoveries/src/net.ts': 'const share_refunded = 1\n',
      'packages/recoveries/node_modules/x/index.js': 'share_refund',
      'packages/recoveries/coverage/lcov.info': 'share_refund',
      'apps/web/.next/server/page.js': 'share_refund',
    }),
    [],
  )
})
