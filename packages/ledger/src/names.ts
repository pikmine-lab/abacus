import type { Executor, Refusal } from '@abacus/platform'

/**
 * How a name is compared: whatever its case, and the blanks around it left out.
 * An interface hands over a name without any, but a row may have been recorded
 * with some, and the unique index of its table compares a name as it is stored.
 */

/** What `String.trim` takes away, for SQL to take away the same. */
const BLANKS =
  '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'

/** The condition a row meets when its `column` holds that name. */
export const holds = (sql: Executor, column: 'name' | 'alias', name: string) =>
  sql`lower(btrim(${sql(column)}, ${BLANKS})) = lower(${name.trim()})`

/** The holders of a name that is not asked about. */
export const NOBODY: PromiseLike<readonly { id: string }[]> = Promise.resolve([])

/**
 * Runs a write that gives a name, and refuses the one that is taken: held by
 * one of `holders`, or by a row the index knows of and this transaction does
 * not see yet. `self` is the row being corrected: a name it already holds is
 * its own, even when another one holds it too.
 */
export async function claim<T>(
  refusal: Refusal,
  holders: PromiseLike<readonly { id: string }[]>,
  self: string | null,
  write: () => Promise<T>,
): Promise<T> {
  const held = await holders
  if (held.length > 0 && !held.some(({ id }) => id === self)) throw refusal
  try {
    return await write()
  } catch (e) {
    throw (e as { code?: string }).code === '23505' ? refusal : e
  }
}
