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

test('logic left in the schema of a module may be listed by the pull request that moves its tables, not later', () => {
  const listed = (...schemaLogic) => ({
    'architecture/legacy.json': {
      ...LEGACY,
      tables: { ...LEGACY.tables, 'ledger.account': [ACCOUNTS] },
      schemaLogic,
    },
  })
  const kind = 'ledger.account has the generated column kind'
  assert.deepEqual(found({ after: { ...MOVE_ACCOUNT, ...listed(kind) } }), [])

  const known = 'identity.user_preference has the CHECK known'
  const before = { ...MOVE_ACCOUNT, ...listed(known, 'identity.user_preference has the CHECK gone') }
  assert.deepEqual(found({ before, after: listed(known) }), [])
  const findings = checkLegacy(
    repository({ before, after: listed(known, 'identity.user_preference has the CHECK added') }),
    'base',
  )
  assert.deepEqual(codes(findings), ['legacy_list_grew architecture/legacy.json'])
  assert.match(findings[0].message, /adds identity\.user_preference has the CHECK added to "schemaLogic"/)
})

test('the calculations a page is allowed only go down, once the base has that list', () => {
  const allowing = (interfaceAmounts) => ({ 'architecture/legacy.json': { ...LEGACY, interfaceAmounts } })
  const page = 'apps/web/src/app/page.tsx'
  assert.deepEqual(found({ before: allowing(undefined), after: allowing({ [page]: 2 }) }), [])
  for (const lower of [{ [page]: 2 }, { [page]: 1 }, {}])
    assert.deepEqual(found({ before: allowing({ [page]: 2 }), after: allowing(lower) }), [])
  for (const more of [{ [page]: 3 }, { [page]: 2, 'apps/mcp/src/main.ts': 1 }]) {
    const findings = checkLegacy(
      repository({ before: allowing({ [page]: 2 }), after: allowing(more) }),
      'base',
    )
    assert.deepEqual(codes(findings), ['legacy_list_grew architecture/legacy.json'])
    assert.match(findings[0].message, /"interfaceAmounts"/)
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

const MIGRATION = 'migrations/0003_drop.sql'
/** What a migration of this change is refused for, core reading `now`, and `then` where the branch left the base. */
const dropping = (migration, now, then = now) =>
  checkLegacy(
    repository({ before: { [ACCOUNTS]: then }, after: { [MIGRATION]: migration, [ACCOUNTS]: now } }),
    'base',
  )
const early = [`legacy_dropped_early ${MIGRATION}`]
const NOTHING = 'export const x = 1\n'
const query = (sql) => `export const x = (tx, row) => tx\`${sql}\`\n`

test('a migration that takes away what packages/core still names is refused, however it does', () => {
  for (const [migration, sql] of [
    ['alter table card drop column note;', 'select note from card'],
    ['alter table only public.card\n  drop note;', 'select c.note from card c'],
    [
      'ALTER TABLE IF EXISTS "card" DROP COLUMN IF EXISTS "note" CASCADE;',
      'select c.note from ledger.card as c',
    ],
    ['alter table card add column label text, drop column note;', 'update card set note = $1'],
    ['alter table card rename column note to label;', 'select id from card where note is null'],
    ['alter table card rename note to label;', 'select card.note from card'],
    ['drop view card_state;', 'select * from card_state'],
    ['drop materialized view if exists ledger.other, ledger.card_state;', 'select 1 from card_state'],
    ['alter view card_state rename to card_status;', 'select 1 from card_state'],
    ['drop table card;', 'select id from account join card on true'],
  ])
    assert.deepEqual(codes(dropping(migration, query(sql))), early, migration)
})

test('the refusal says what goes, where the migration does it and who names it', () => {
  const [finding, ...others] = dropping(
    '-- drop view account_state;\n\nalter table card\n  drop column note;\n',
    `\n${query('select note from card')}`,
  )
  assert.deepEqual(others, [])
  assert.equal(finding.line, 4)
  assert.match(finding.message, /card\.note/)
  assert.match(finding.message, /accounts\.ts:2 still names/)
})

test('what the change itself stops naming is refused too: the version in service still reads it', () => {
  const findings = dropping('alter table card drop column note;', NOTHING, query('select note from card'))
  assert.deepEqual(codes(findings), early)
  assert.match(findings[0].message, /later pull request/)
  assert.deepEqual(dropping('drop view card_state;', NOTHING), [])
  const clause = query('with card_state as (select 1) select * from card_state')
  assert.deepEqual(dropping('drop view card_state;', clause), [])
  assert.deepEqual(
    codes(dropping('drop view card_state;', NOTHING, query('select 1 from card_state'))),
    early,
  )
})

test('a column read with the whole row is named by the property that holds it', () => {
  const migration = 'alter table card drop column spending_limit;'
  const row = '$' + '{tx(row)}'
  const uses = (sql, code = 'export const y = (card) => card.spendingLimit\n') => query(sql) + code
  for (const sql of [
    'select * from card',
    'select c.* from card c',
    `insert into card ${row} returning id`,
    `update card set ${row}, updated_at = now()`,
    'delete from card returning *',
  ]) {
    assert.deepEqual(codes(dropping(migration, uses(sql))), early, sql)
    assert.deepEqual(dropping(migration, uses(sql, '// spendingLimit is gone\n')), [], sql)
  }
  for (const sql of [
    'select id from card',
    'select count(*) from card',
    'select a.* from account a join card c on true',
  ])
    assert.deepEqual(dropping(migration, uses(sql)), [], sql)
})

test('a column of the same name in another table is not the one that goes', () => {
  const migration = 'alter table card drop column note;'
  for (const sql of [
    'select note from account',
    'select a.note from account a join card c on c.id = a.id',
    'select account.note from account join card on true',
    'with recent as (select id from card) select r.note from recent r',
  ])
    assert.deepEqual(dropping(migration, query(sql)), [], sql)
  for (const sql of ['update account set note = 1', 'select c.note from account c'])
    assert.deepEqual(dropping(migration, query('select c.id from card c') + query(sql)), [], sql)
})

test('a column a fragment names counts where its table is named in the same file', () => {
  const migration = 'alter table card drop column note;'
  const fragment = 'export const noted = (tx) => tx`c.note is not null`\n'
  assert.deepEqual(codes(dropping(migration, fragment + query('select c.id from card c'))), early)
  assert.deepEqual(dropping(migration, fragment + query('select id from account')), [])
})

test('what the migration puts back, and the other ways to alter a table, take nothing away', () => {
  const read = query('select note, id from card_state, card')
  for (const migration of [
    'drop view card_state;\ncreate view card_state as select 1;',
    'alter table card drop column note;\nalter table card add column note text;',
    'alter table card drop column note, add column if not exists note text;',
    'alter table card alter column note drop not null, alter column id drop default;',
    'alter table card drop constraint note;',
    'alter table card rename constraint note to id;',
    'drop index note;',
    'alter table card set schema ledger;\nalter table account drop column note;',
  ])
    assert.deepEqual(
      codes(dropping(migration, read)).filter((code) => code.startsWith('legacy_dropped_early')),
      [],
      migration,
    )
})

test('a migration of the base is not judged again', () => {
  const before = { 'migrations/0002_old.sql': 'alter table account drop column note;\n' }
  assert.deepEqual(found({ before, after: { [ACCOUNTS]: query('select note from account') } }), [])
})
