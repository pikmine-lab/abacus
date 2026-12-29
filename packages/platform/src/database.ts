import postgres from 'postgres'

/**
 * What a datasource runs its queries on: either the pool itself or an open
 * transaction.
 *
 * Datasources take one as a parameter so that several of them can take part in
 * a single transaction. Confirming a commitment occurrence means inserting the
 * movement and advancing the commitment's next due date: those must succeed or
 * fail together, which is impossible if every datasource opens its own
 * connection.
 *
 * This abstraction is not here to make the driver swappable. That will not
 * happen, and pretending otherwise would buy nothing.
 */
export type Executor = postgres.ISql

/** An open transaction: an `Executor` whose writes are kept together or not at all. */
export type Transaction = postgres.TransactionSql

/**
 * Drops undefined entries: the driver rejects them in insert/update helpers,
 * and "absent" must mean "column default", never "null on purpose".
 */
export function compact<T extends object>(row: T): T {
  return Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined)) as T
}

/**
 * Where an unqualified table name is looked up. The schema of a module is
 * listed before it exists, so that moving a table into it breaks neither the
 * queries that name the table alone nor the image deployed before the move.
 * `public` comes first: it is where a table created without a schema goes.
 *
 * Set on the connection rather than on the database: a dump restored elsewhere
 * would lose a database setting.
 */
export const SCHEMAS: readonly string[] = [
  'public',
  'ledger',
  'market',
  'identity',
  'commitments',
  'recoveries',
  'investments',
  'business',
]

let pool: postgres.Sql | undefined

/**
 * The connection is built from DATABASE_URL alone. The host name is generated
 * by the hosting provider and must never be hardcoded: recreating the instance
 * would change it and break the application.
 */
export function db(): postgres.Sql {
  if (!pool) {
    const url = process.env.DATABASE_URL
    if (!url) throw new Error('DATABASE_URL is not set')
    pool = postgres(url, {
      connection: { search_path: SCHEMAS.join(',') },
      transform: postgres.camel,
      types: {
        // Keep `date` columns as plain 'YYYY-MM-DD' strings: the domain
        // reasons in calendar days, and a Date object would drag timezones
        // into every comparison.
        date: {
          to: 1082,
          from: [1082],
          serialize: (v: string) => v,
          parse: (v: string) => v,
        },
      },
    })
  }
  return pool
}

/** Runs `work` in one transaction: every write is kept, or none when it throws. */
export async function inTransaction<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
  return (await db().begin(work)) as T
}

export async function closeDb(): Promise<void> {
  await pool?.end()
  pool = undefined
}
