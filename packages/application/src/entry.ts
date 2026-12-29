import { type RateNeed, type Rates, writeAtRates } from '@abacus/core/services/fx'
import {
  type CalendarDate,
  db,
  type Executor,
  inTransaction,
  logEvent,
  REFUSAL_CODES,
  Refusal,
  type RefusalCode,
  type TimeZone,
} from '@abacus/platform'
import * as z from 'zod'
import { throughLegacy } from './legacy.ts'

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
 * How the check of a field says its own refusal: given to `refine` or
 * `addIssue`, the entry refuses with that code rather than `invalid_input`.
 */
export function refusedWith(code: RefusalCode, message: string) {
  return { message, params: { refusal: code } }
}

/** The code an input is refused with: that of its first fault, in the order of the fields. */
export function refusalOf({ issues: [first] }: z.ZodError): RefusalCode {
  const own: unknown = first?.code === 'custom' ? first.params?.refusal : undefined
  return REFUSAL_CODES.find((code) => code === own) ?? 'invalid_input'
}

/** What every entry declares, whatever runs it. */
interface Declaration<A extends Access, I extends z.ZodType, O extends z.ZodType> {
  name: string
  access: A
  input: I
  output: O
}

/**
 * What is the same for every entry: who may call it is checked first, then its
 * input, and only then does `work` start. `answer` checks a result against the
 * output: called inside the transaction, a malformed result cancels it. An
 * error that is not a refusal is logged by the entry and the person, never by
 * its message, which may quote what they entered.
 */
function entryOf<A extends Access, I extends z.ZodType, O extends z.ZodType>(
  kind: Entry['kind'],
  { name: entryName, access, input, output }: Declaration<A, I, O>,
  work: (
    scopeOn: (sql: Executor) => Scope<A>,
    input: z.output<I>,
    answer: (result: z.input<O>) => z.output<O>,
  ) => Promise<z.output<O>>,
): Entry<z.input<I>, z.output<O>> {
  async function call(context: Context | null, raw: z.input<I>): Promise<z.output<O>> {
    if (access === 'owner' && !context) throw new Refusal('unauthenticated', `${entryName} needs a person`)
    const parsed = input.safeParse(raw)
    if (!parsed.success) throw new Refusal(refusalOf(parsed.error), z.prettifyError(parsed.error))

    try {
      return await work(
        (sql) => ({ sql, context }) as Scope<A>,
        parsed.data,
        (result) => output.parse(result),
      )
    } catch (error) {
      if (!(error instanceof Refusal))
        logEvent('entry_failed', { entry: entryName, ...(context && { userId: context.userId }) })
      throw error
    }
  }

  return Object.assign(call, { entryName, kind, access, input, output })
}

/** Makes an entry. A gesture runs in one transaction: whatever fails, nothing it wrote is kept. */
export function defineEntry<A extends Access, I extends z.ZodType, O extends z.ZodType>(
  spec: Declaration<A, I, O> & {
    kind: 'gesture' | 'query'
    run(scope: Scope<A>, input: z.output<I>): Promise<z.input<O>>
  },
): Entry<z.input<I>, z.output<O>> {
  return entryOf(spec.kind, spec, (scopeOn, input, answer) => {
    const runOn = async (sql: Executor) => answer(await spec.run(scopeOn(sql), input))
    return spec.kind === 'gesture' ? inTransaction(runOn) : runOn(db())
  })
}

/**
 * Makes a gesture that converts a currency. `needs` says, before the
 * transaction opens, the rates it will convert at: reading one may ask a source
 * over the network. `run` then asks for them through `rates`, which refuses one
 * that does not exist. When it asks for a rate `needs` did not name, because
 * what `needs` read has changed since, the transaction is cancelled, the rate
 * is read, and both run again. So `run` may run several times: all it does goes
 * through its `sql`, and it leaves its input as it is.
 *
 * Whatever `needs` and `run` call in packages/core, its refusals come out as
 * refusals: neither has to call `throughLegacy`.
 */
export function defineGestureAtRates<I extends z.ZodType, O extends z.ZodType>(
  spec: Declaration<'owner', I, O> & {
    needs(scope: Scope<'owner'>, input: z.output<I>): Promise<readonly RateNeed[]>
    run(scope: Scope<'owner'> & { rates: Rates }, input: z.output<I>): Promise<z.input<O>>
  },
): Entry<z.input<I>, z.output<O>> {
  return entryOf('gesture', spec, (scopeOn, input, answer) =>
    throughLegacy(() =>
      writeAtRates(
        (sql) => spec.needs(scopeOn(sql), input),
        undefined,
        async (tx, rates) => answer(await spec.run({ ...scopeOn(tx), rates }, input)),
      ),
    ),
  )
}
