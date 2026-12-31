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

/** The first of these tables that this version of the schema has, null when it has none. */
async function placeOf(sql, ...names) {
  const [{ place }] = await sql`
    select coalesce(${sql.unsafe(names.map((name) => `to_regclass('${name}')`).join(', '))})::text as place`
  return place
}

/** What links each movement to a commitment it pays, as a query. */
async function paymentsQuery(sql) {
  const table = await placeOf(sql, 'commitments.payment')
  return table
    ? `select movement_id, commitment_id from ${table}`
    : 'select id as movement_id, commitment_id from ledger.movement where commitment_id is not null'
}

const targetsById = (rows) => Object.fromEntries(rows.map(({ id, target }) => [id, target]))

/**
 * The commitment each movement pays, by the id of the movement, wherever this
 * version of the schema keeps it, and the lines of a schedule settled by a
 * movement that does not pay their commitment.
 */
export async function readPayments(sql) {
  const link = await paymentsQuery(sql)
  const line = await placeOf(sql, 'commitments.financing_installment', 'public.financing_installment')
  const paid = await sql.unsafe(
    `select movement_id::text as id, commitment_id::text as target from (${link}) p`,
  )
  const astray = await sql.unsafe(`
    select i.id::text from ${line} i left join (${link}) p on p.movement_id = i.movement_id
    where i.movement_id is not null and p.commitment_id is distinct from i.commitment_id
    order by 1`)
  return { commitments: targetsById(paid), astray: astray.map(({ id }) => id) }
}

/**
 * What each income pays back or was received for, by the id of the movement:
 * a table of the module once there is one, a column of the movement before.
 * `astray`: the movements linked to what belongs to another user.
 */
async function readIncomeLinks(sql, { table, column, target, to }) {
  const place = await placeOf(sql, table)
  const query = place
    ? `select movement_id, ${target} as target from ${place}`
    : `select id as movement_id, ${column} as target from ledger.movement where ${column} is not null`
  const rows = await sql.unsafe(`
    select l.movement_id::text as id, l.target::text, m.user_id is distinct from t.user_id as astray
    from (${query}) l left join ledger.movement m on m.id = l.movement_id left join ${to} t on t.id = l.target
    order by 1`)
  return {
    query,
    links: { targets: targetsById(rows), astray: rows.filter(({ astray }) => astray).map(({ id }) => id) },
  }
}

/**
 * The financings paid in another order than their contract, with the months
 * each payment counts in. The order is read here in Postgres: a moment there
 * is finer than a date of JavaScript, which would take two payments for one.
 */
async function readDisordered(sql, commitment) {
  const line = await placeOf(sql, 'commitments.financing_installment', 'public.financing_installment')
  const paidFirst = 'coalesce(m.purchased_on, m.happened_on), m.created_at, m.id'
  return await sql.unsafe(`
    with paid as (
      select c.id::text, m.id::text as movement, to_char(m.happened_on, 'YYYY-MM') as cash,
             to_char(m.counted_in_month, 'YYYY-MM') as accrual,
             row_number() over (partition by c.id order by coalesce(i.position, 0), ${paidFirst}) as contract,
             row_number() over (partition by c.id order by ${paidFirst}) as turn
      from ${commitment} c join (${await paymentsQuery(sql)}) p on p.commitment_id = c.id
      join ledger.movement m on m.id = p.movement_id
      left join ${line} i on i.movement_id = m.id
      where c.kind = 'financing')
    select id, json_agg(json_build_object('id', movement, 'cash', cash, 'accrual', accrual) order by turn) as payments
    from paid group by id having bool_or(contract <> turn) order by id`)
}

/** What is recorded over a rule the gestures hold: it may be there from before, and says nothing of the migration. */
async function readOverRule(sql, { share, commitment, refunds }) {
  const plan = await placeOf(sql, 'recoveries.advance_share_installment', 'public.advance_share_installment')
  const named = async (query) => (await sql.unsafe(query)).map(({ row }) => row)
  return {
    aboveExpense: await named(`
      select 'movement ' || m.id as row from ledger.movement m join ${share} s on s.movement_id = m.id
      group by m.id having sum(s.amount) > m.amount
      union all
      select 'engagement ' || c.id from ${commitment} c join ${share} s on s.commitment_id = c.id
      group by c.id having sum(s.amount) filter (where not s.per_occurrence) > c.total_amount
        or c.kind = 'subscription' and sum(s.amount) filter (where s.per_occurrence) > c.amount
      order by 1`),
    aboveShare: await named(`
      select 'advance_share ' || s.id as row from ${share} s join (${refunds}) r on r.target = s.id
      join ledger.movement m on m.id = r.movement_id
      group by s.id having sum(m.amount) > s.amount order by 1`),
    offPlan: await named(`
      select 'advance_share ' || s.id as row from ${share} s join ${plan} l on l.share_id = s.id
      group by s.id having sum(l.amount) <> s.amount order by 1`),
  }
}

/** What pays back, what was received for a commitment, and what the comparison tells apart about them. */
export async function readRecoveries(sql) {
  const share = await placeOf(sql, 'recoveries.advance_share', 'public.advance_share')
  const commitment = await placeOf(sql, 'commitments.commitment', 'public.commitment')
  const refunds = await readIncomeLinks(sql, {
    table: 'recoveries.refund',
    column: 'refunds_share_id',
    target: 'share_id',
    to: share,
  })
  const fundings = await readIncomeLinks(sql, {
    table: 'recoveries.reserve_funding',
    column: 'reserves_commitment_id',
    target: 'commitment_id',
    to: commitment,
  })
  return {
    refunds: refunds.links,
    fundings: fundings.links,
    disordered: await readDisordered(sql, commitment),
    overRule: await readOverRule(sql, { share, commitment, refunds: refunds.query }),
  }
}
