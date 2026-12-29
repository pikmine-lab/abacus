import {
  type CalendarDate,
  db,
  type Executor,
  inTransaction,
  logEvent,
  Refusal,
  type TimeZone,
} from '@abacus/platform'
import * as z from 'zod'

/** Who may call an entry: anyone, or a signed-in person, for their own data. */
export type Access = 'public' | 'owner'

/** The person an entry runs for. Their day is read once, so that one call never spans two. */
export interface Context {
  readonly userId: string
  readonly timeZone: TimeZone
  readonly today: CalendarDate
}

/** What an entry works with. `sql` is the open transaction in a gesture, the pool in a query. */
export interface Scope<A extends Access> {
  sql: Executor
  context: A extends 'owner' ? Context : Context | null
}

/**
 * One gesture or one query, as an interface calls it. `Entry` alone is any of
 * them: an entry of unknown shape takes no input the compiler can vouch for,
 * hence `never`.
 */
export interface Entry<I = never, O = unknown> {
  (context: Context | null, input: I): Promise<O>
  readonly entryName: string
  readonly kind: 'gesture' | 'query'
  readonly access: Access
  readonly input: z.ZodType
  readonly output: z.ZodType
}

/**
 * Makes an entry: who may call it is checked first, then its input, and only
 * then does `run` start. A gesture runs in one transaction, its result checked
 * inside it: whatever fails, nothing it wrote is kept. An error that is not a
 * refusal is logged by the entry and the person, never by its message, which
 * may quote what they entered.
 */
export function defineEntry<A extends Access, I extends z.ZodType, O extends z.ZodType>(spec: {
  name: string
  kind: 'gesture' | 'query'
  access: A
  input: I
  output: O
  run(scope: Scope<A>, input: z.output<I>): Promise<z.input<O>>
}): Entry<z.input<I>, z.output<O>> {
  const { name: entryName, kind, access, input, output } = spec

  async function call(context: Context | null, raw: z.input<I>): Promise<z.output<O>> {
    if (access === 'owner' && !context) throw new Refusal('unauthenticated', `${entryName} needs a person`)
    const parsed = input.safeParse(raw)
    if (!parsed.success) throw new Refusal('invalid_input', z.prettifyError(parsed.error))

    const runOn = async (sql: Executor) =>
      output.parse(await spec.run({ sql, context } as Scope<A>, parsed.data))
    try {
      return await (kind === 'gesture' ? inTransaction(runOn) : runOn(db()))
    } catch (error) {
      if (!(error instanceof Refusal))
        logEvent('entry_failed', { entry: entryName, ...(context && { userId: context.userId }) })
      throw error
    }
  }

  return Object.assign(call, { entryName, kind, access, input, output })
}
