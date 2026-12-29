import type { Executor } from './database.ts'

/**
 * What the schemas of the modules hold beyond structure, as `logic_in_schema`
 * lines: a CHECK, a generated column, a view, a function or a trigger.
 *
 * A rule lives in its module, where it is named, tested and refused with a
 * code. One left in the database would be a second truth, that the module does
 * not see and that a migration alone can correct.
 *
 * Read from the catalogue rather than from the migrations: a table moved from
 * `public` brings its constraints along, which no migration then names. Every
 * schema but `public` belongs to a module, `public` keeping the tables that
 * have none yet.
 */
export async function schemaLogic(executor: Executor): Promise<string[]> {
  const schemas = await executor<{ oid: number }[]>`
    select oid from pg_namespace
    where nspname not in ('public', 'information_schema') and nspname !~ '^pg_'
  `
  if (!schemas.length) throw new Error('no schema of a module in this database: is it migrated?')

  const modules = schemas.map(({ oid }) => oid)
  const found = await executor<{ logic: string }[]>`
    with logic (schema, name, what) as (
      select connamespace, coalesce(relname, typname), 'has the CHECK ' || conname
      from pg_constraint
      left join pg_class on pg_class.oid = conrelid
      left join pg_type on pg_type.oid = contypid
      where contype = 'c'
      union all
      select relnamespace, relname, 'has the generated column ' || attname
      from pg_attribute join pg_class on pg_class.oid = attrelid
      where attgenerated <> '' and not attisdropped
      union all
      select relnamespace, relname, 'is a view' from pg_class where relkind in ('v', 'm')
      union all
      select pronamespace, proname, 'is a function' from pg_proc
      union all
      select relnamespace, relname, 'has the trigger ' || tgname
      from pg_trigger join pg_class on pg_class.oid = tgrelid
      where not tgisinternal
    )
    select 'logic_in_schema: ' || nspname || '.' || name || ' ' || what as logic
    from logic join pg_namespace on pg_namespace.oid = schema
    where schema = any(${modules}::oid[])
    order by logic
  `
  return found.map(({ logic }) => logic)
}
