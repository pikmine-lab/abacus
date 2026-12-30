import assert from 'node:assert/strict'
import { test } from 'node:test'
import { queriesOf } from './sql.mjs'

/** The tables a query names, as the source of a file holding it would show them. */
const tables = (query) =>
  queriesOf(`const rows = await sql\`${query}\``).flatMap((found) =>
    found.tables.map(({ schema, name }) => (schema ? `${schema}.${name}` : name)),
  )

test('a table is read wherever a statement names one', () => {
  assert.deepEqual(tables('select * from a.t'), ['a.t'])
  assert.deepEqual(tables('SELECT * FROM a.t AS x LEFT JOIN b.u ON x.id = b.u.id'), ['a.t', 'b.u'])
  assert.deepEqual(tables('select * from a.t x, b.u y, only c.v where x.id in (1, 2)'), ['a.t', 'b.u', 'c.v'])
  assert.deepEqual(tables('select * from a.t join b.u on t.id = u.id, c.v'), ['a.t', 'b.u', 'c.v'])
  assert.deepEqual(tables('insert into a.t (id, name) select id, name from u'), ['a.t', 'u'])
  assert.deepEqual(tables('update a.t set x = 1, y = 2 from b.u where t.id = u.id'), ['a.t', 'b.u'])
  assert.deepEqual(tables('delete from a.t using b.u where t.id = u.id'), ['a.t', 'b.u'])
  assert.deepEqual(tables('truncate table a.t, u'), ['a.t', 'u'])
  assert.deepEqual(tables('merge into a.t using b.u on t.id = u.id when matched then delete'), ['a.t', 'b.u'])
  assert.deepEqual(tables('select (select max(x) from a.t), 1 where exists (select 1 from u)'), ['a.t', 'u'])
  assert.deepEqual(tables('select * from "a"."t"'), ['a.t'])
})

test('what is not a table is not taken for one', () => {
  assert.deepEqual(tables('select extract(year from day), trim(both from name) from a.t'), ['a.t'])
  assert.deepEqual(tables('select * from a.t where x is distinct from y'), ['a.t'])
  assert.deepEqual(tables('select * from generate_series(1, 3) n join unnest(ids) i on true'), [])
  assert.deepEqual(tables('select * from (select 1) s cross join lateral (select 2) r'), [])
  assert.deepEqual(tables('select * from a.t join b.u using (id) for update of t skip locked'), [
    'a.t',
    'b.u',
  ])
  assert.deepEqual(tables('insert into a.t values (1) on conflict (id) do update set x = 2'), ['a.t'])
  assert.deepEqual(tables("select 'from u' -- from v\n /* join w */ from a.t"), ['a.t'])
})

test('a name a WITH clause gives is not a table, even used from another template of the file', () => {
  assert.deepEqual(
    tables('with recursive x as (select * from a.t), y (id) as materialized (select 1) select * from x, y'),
    ['a.t'],
  )
  const source = 'const rest = sql`select * from x`\nsql`with x as (select 1) ' + '$' + '{rest}`'
  assert.deepEqual(
    queriesOf(source).flatMap((found) => found.tables),
    [],
  )
})

test('a table named by an expression stands as $: its name cannot be read', () => {
  const hole = '$' + '{table}'
  assert.deepEqual(tables(`select * from ${hole} where id = ${hole}`), ['$'])
  assert.deepEqual(tables(`select * from a.${hole}`), ['a.$'])
})

test('each query carries the line of what it names, across interpolations that span lines', () => {
  const open = '$' + '{'
  const source = [
    '// from comment',
    'const note = `update from here`',
    'const q = tx<Row[]>`',
    `  select ${open}cols({`,
    '    a: 1,',
    '  })}',
    '  from t',
    `  ${open}ok ? tx\`join u on true\` : tx\`\`}`,
    '`',
  ].join('\n')
  assert.deepEqual(
    queriesOf(source).flatMap(({ line, tables }) => tables.map((table) => [line, table.name, table.line])),
    [
      [3, 't', 7],
      [8, 'u', 8],
    ],
  )
})

test('a query handed to unsafe is one too', () => {
  assert.deepEqual(
    queriesOf("db().unsafe('select * from t')").flatMap((found) => found.tables.map(({ name }) => name)),
    ['t'],
  )
  assert.equal(queriesOf('db().unsafe(script)').length, 1)
})

test('a table comes with the other name the query gives it, a clause of its WITH as well', () => {
  const sources = (query) =>
    queriesOf(`sql\`${query}\``).flatMap((found) => found.sources.map(({ name, alias }) => [name, alias]))
  assert.deepEqual(
    sources('with x as (select 1 from a.t) select 1 from x r join b.u as "Own" on true left join v on true'),
    [
      ['t', undefined],
      ['x', 'r'],
      ['u', 'Own'],
      ['v', undefined],
    ],
  )
  assert.deepEqual(sources('update t set x = 1'), [['t', undefined]])
  assert.deepEqual(sources('insert into t values (1)'), [['t', undefined]])
})

test('a column comes with what it is read on, and * stands for all of them', () => {
  const [{ columns }] = queriesOf('sql`\nselect m.note, "Own", r.*\nfrom a.t m`')
  assert.deepEqual(
    columns.filter(({ line }) => line === 2),
    [
      { qualifier: undefined, name: 'select', line: 2 },
      { qualifier: 'm', name: 'note', line: 2 },
      { qualifier: undefined, name: 'Own', line: 2 },
      { qualifier: 'r', name: '*', line: 2 },
    ],
  )
})

test('a query that takes or writes whole rows is told from one that names its columns', () => {
  const hole = '$' + '{row}'
  const whole = (query) => queriesOf(`sql\`${query}\``)[0].whole
  for (const query of [
    'select * from t',
    'delete from t returning *',
    `insert into t ${hole}`,
    `update t set ${hole}`,
  ])
    assert.equal(whole(query), true, query)
  for (const query of [
    'select count(*), 2 * x from t',
    `insert into t (x) values (${hole})`,
    'select m.* from t m',
  ])
    assert.equal(whole(query), false, query)
})
