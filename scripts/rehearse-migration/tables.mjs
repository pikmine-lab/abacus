// Every row of the database, as something to compare: its key, its links one
// by one, and a digest of the rest. A link is a column under a foreign key.
//
// No code of abacus counts links, in either version, hence this reading of its
// own. It takes the tables from the catalog of Postgres, by their name without
// a schema: a table that moves is still the same one.

const CATALOG = `
  select c.relname as name, format('%I.%I', n.nspname, c.relname) as source,
    (select array_agg(a.attname::text order by a.attnum) from pg_attribute a
     where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
    (select array_agg(a.attname::text order by a.attnum) from pg_constraint k
     join pg_attribute a on a.attrelid = c.oid and a.attnum = any(k.conkey)
     where k.conrelid = c.oid and k.contype = 'p') as key,
    coalesce((select array_agg(distinct a.attname::text order by a.attname::text) from pg_constraint k
     join pg_attribute a on a.attrelid = c.oid and a.attnum = any(k.conkey)
     where k.conrelid = c.oid and k.contype = 'f'), '{}') as links
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind = 'r' and n.nspname not in ('pg_catalog', 'information_schema')
    and c.relname <> 'schema_migrations'
  order by 1`

const quoted = (column) => `"${column.replaceAll('"', '""')}"`

/** `like` gives the columns to read from what was read before the migration: those it adds are not compared. */
export async function readTables(sql, like) {
  const tables = {}
  for (const { name, source, ...found } of await sql.unsafe(CATALOG)) {
    if (like && !like[name]) continue
    const { columns, key, links } = like?.[name] ?? found
    const texts = links.map((column) => `${quoted(column)}::text`)
    const names = links.map((column) => `'${column.replaceAll("'", "''")}'`)
    const rows = await sql.unsafe(`
      select concat_ws(' ', ${key.map(quoted).join(', ')}) as key, array[${texts}]::text[] as links,
             md5((to_jsonb(t) - array[${names}]::text[])::text) as rest
      from (select ${columns.map(quoted).join(', ')} from ${source}) t`)
    tables[name] = {
      columns,
      key,
      links,
      rows: Object.fromEntries(rows.map(({ key, ...row }) => [key, row])),
    }
  }
  return tables
}

/**
 * The commitment each movement pays, by the id of the movement, wherever this
 * version of the schema keeps it, and the lines of a schedule settled by a
 * movement that does not pay their commitment.
 */
export async function readPayments(sql) {
  const [{ link, line }] = await sql`
    select case when to_regclass('commitments.payment') is null
                then 'select id as movement_id, commitment_id from ledger.movement where commitment_id is not null'
                else 'select movement_id, commitment_id from commitments.payment' end as link,
           coalesce(to_regclass('commitments.financing_installment'),
                    to_regclass('public.financing_installment'))::text as line`
  const paid = await sql.unsafe(
    `select movement_id::text as id, commitment_id::text as pays from (${link}) p`,
  )
  const astray = await sql.unsafe(`
    select i.id::text from ${line} i left join (${link}) p on p.movement_id = i.movement_id
    where i.movement_id is not null and p.commitment_id is distinct from i.commitment_id
    order by 1`)
  return {
    commitments: Object.fromEntries(paid.map(({ id, pays }) => [id, pays])),
    astray: astray.map(({ id }) => id),
  }
}
