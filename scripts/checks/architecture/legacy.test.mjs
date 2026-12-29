import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { codes, fakeRepository, LEGACY, writeFiles } from './fake-repository.mjs'
import { checkLegacy } from './legacy.mjs'

const git = (root, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root })

/** A repository whose branch `base` holds the clean one with `before`, and its working tree `after` on top. */
function repository({ before = {}, after = {} } = {}) {
  const root = fakeRepository(before)
  git(root, 'init', '--quiet', '--initial-branch=base')
  git(root, 'add', '--all')
  git(root, 'commit', '--quiet', '--message=base')
  git(root, 'switch', '--quiet', '--create=work')
  writeFiles(root, after)
  return root
}

const found = (changes) => codes(checkLegacy(repository(changes), 'base'))

const ACCOUNTS = 'packages/core/src/services/accounts.ts'
const listing = (tables) => ({
  'architecture/legacy.json': { ...LEGACY, tables: { ...LEGACY.tables, ...tables } },
})
const MOVE_ACCOUNT = {
  'migrations/0003_ledger.sql': 'create schema ledger;\nALTER TABLE account\n  SET SCHEMA ledger; -- moved\n',
}

test('packages/core naming only its own tables, and those the list allows it, passes', () => {
  assert.deepEqual(found(), [])
})

test('a file of packages/core naming a table of a migrated module outside the list is refused', () => {
  for (const sql of ['select * from user_preference', 'update identity.user_preference set x = 1'])
    assert.deepEqual(
      found({ after: { [ACCOUNTS]: `export const x = (tx) => tx\`${sql}\`\n` } }),
      [`legacy_access_not_listed ${ACCOUNTS}`],
      sql,
    )
})

test('a file is refused once per table, however many of its queries name it', () => {
  const read = 'tx`select * from user_preference`'
  assert.deepEqual(found({ after: { [ACCOUNTS]: `export const x = (tx) => [${read}, ${read}]\n` } }), [
    `legacy_access_not_listed ${ACCOUNTS}`,
  ])
})

test('a table a migration creates in the schema of a module belongs to it as well', () => {
  const after = {
    'migrations/0003_link.sql': 'create table if not exists identity.device (id uuid);\n',
    [ACCOUNTS]: 'export const x = (tx) => tx`select * from device`\n',
  }
  assert.deepEqual(found({ after }), [`legacy_access_not_listed ${ACCOUNTS}`])
})

test('the refusal names the table, the module to call and where the list is', () => {
  const root = repository({
    after: { [ACCOUNTS]: '\nexport const x = (tx) => tx`select * from user_preference`\n' },
  })
  const [finding] = checkLegacy(root, 'base')
  assert.equal(finding.line, 2)
  assert.match(finding.message, /identity\.user_preference/)
  assert.match(finding.message, /@abacus\/identity/)
  assert.match(finding.message, /architecture\/legacy\.json/)
})

test('moving a table requires listing who still names it, and the pull request that moves it may', () => {
  assert.deepEqual(found({ after: MOVE_ACCOUNT }), [`legacy_access_not_listed ${ACCOUNTS}`])
  assert.deepEqual(found({ after: { ...MOVE_ACCOUNT, ...listing({ 'ledger.account': [ACCOUNTS] }) } }), [])
})

test('a line added for a module the base has already migrated is refused, for a known table or a new one', () => {
  const datasource = LEGACY.tables['identity.user_preference']
  assert.deepEqual(found({ after: listing({ 'identity.user_preference': [...datasource, ACCOUNTS] }) }), [
    'legacy_list_grew architecture/legacy.json',
  ])
  assert.deepEqual(found({ after: listing({ 'identity.device': [ACCOUNTS] }) }), [
    'legacy_list_grew architecture/legacy.json',
  ])
})

test('an entry left to packages/core, a loose tsconfig or a missing one, added since the base is refused, naming it', () => {
  for (const list of ['entries', 'looseTsconfigs', 'withoutTsconfig']) {
    const before = { 'architecture/legacy.json': { ...LEGACY, [list]: ['known', 'gone'] } }
    const after = (lines) => ({ 'architecture/legacy.json': { ...LEGACY, [list]: lines } })
    assert.deepEqual(found({ before, after: after(['known']) }), [], list)

    const findings = checkLegacy(repository({ before, after: after(['known', 'added']) }), 'base')
    assert.deepEqual(codes(findings), ['legacy_list_grew architecture/legacy.json'], list)
    assert.match(findings[0].message, /adds added to/)
    assert.match(findings[0].message, new RegExp(`"${list}"`))
  }
})

test('a column written twice may be added: each step brings those of its module', () => {
  const after = { 'architecture/legacy.json': { ...LEGACY, columns: ['ledger.movement.commitment_id'] } }
  assert.deepEqual(found({ after }), [])
})

test('a list that shrinks passes, once its file no longer names the table', () => {
  const after = {
    'architecture/legacy.json': { ...LEGACY, tables: {} },
    'packages/core/src/db/datasources/preferences.ts': "export { read } from '@abacus/identity'\n",
  }
  assert.deepEqual(found({ after }), [])
})

test('a base without the list, as before the first step, lets the first lines in', () => {
  const before = { 'architecture/legacy.json': null, 'migrations/0002_identity.sql': null }
  const after = {
    'architecture/legacy.json': {
      ...LEGACY,
      entries: ['movement.declare'],
      looseTsconfigs: ['tsconfig.json'],
    },
    'migrations/0002_identity.sql': 'alter table user_preference set schema identity;\n',
  }
  assert.deepEqual(found({ before, after }), [])
})

test('the base is where the branch left it: what it gained since does not count', () => {
  const root = repository()
  git(root, 'switch', '--quiet', 'base')
  writeFiles(root, MOVE_ACCOUNT)
  git(root, 'add', '--all')
  git(root, 'commit', '--quiet', '--message=ledger')
  git(root, 'switch', '--quiet', 'work')
  writeFiles(root, { ...MOVE_ACCOUNT, ...listing({ 'ledger.account': [ACCOUNTS] }) })
  assert.deepEqual(codes(checkLegacy(root, 'base')), [])
})

test('a base that cannot be read is refused: the comparison did not happen', () => {
  const findings = checkLegacy(repository(), 'origin/nowhere')
  assert.deepEqual(codes(findings), ['base_unreadable architecture/legacy.json'])
  assert.match(findings[0].message, /git fetch/)
})

test('no file of packages/core, or no migration to read, is refused', () => {
  const files = {
    'packages/core/src/db/client.ts': null,
    'packages/core/src/db/datasources/preferences.ts': null,
    [ACCOUNTS]: null,
    'packages/core/src/services/activityStatement.ts': null,
  }
  assert.deepEqual(found({ before: files }), ['nothing_to_check packages/core/src'])
  const migrations = {
    'migrations/0001_init.sql': null,
    'migrations/0002_identity.sql': null,
    'migrations/README.md': 'moved',
  }
  assert.deepEqual(found({ before: migrations }), ['nothing_to_check migrations'])
})
