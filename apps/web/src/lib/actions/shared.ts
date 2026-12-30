import { contextFor, createActor, decimalText, listActors, Refusal } from '@abacus/application'
import type { PeriodUnit } from '@abacus/application/vocabulary'
import { auth } from '@abacus/auth'
import { DomainError } from '@abacus/core/domain/errors'
import { revalidatePath } from 'next/cache'
import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { getLocale, getTranslations } from 'next-intl/server'
import { INTL_LOCALE } from '@/i18n/config'
import type { Messages } from '@/i18n/messages/fr'
import { getFormat } from '@/lib/format-server'
import { returnPath } from '@/lib/return-path'

/** Why a gesture was refused: a code that never changes with the wording, and what to say about it. */
export interface Refused {
  code: string
  message: string
}

export interface FormState {
  /** Message that belongs to the form as a whole (a rejected domain rule). */
  error?: string
  /** Messages that belong to one field each, keyed by its input name. */
  fields?: Record<string, string>
  ok?: boolean
  /** What a declaration wrote, so its acknowledgement can lead to it. */
  id?: string
}

/**
 * What a field must be for the form to make sense. Validation lives here, not
 * in HTML `required`: a Radix Select has no native validatable input, so the
 * browser used to anchor its bubble on some other field entirely, and native
 * bubbles break out of the interface anyway.
 */
type FieldKind = 'text' | 'amount' | 'count' | 'date'

export interface FieldRule {
  name: string
  kind?: FieldKind
}

export async function checkFields(
  formData: FormData,
  rules: FieldRule[],
): Promise<Record<string, string> | null> {
  const n = await numbersOf(formData)
  const t = await getTranslations('actions.fields')
  const errors: Record<string, string> = {}
  for (const { name, kind = 'text' } of rules) {
    const raw = str(formData, name)
    if (raw === '') {
      errors[name] = t('required')
      continue
    }
    if (kind === 'amount') {
      const value = n.num(name)
      if (!Number.isFinite(value)) errors[name] = t('invalidAmount')
      else if (value <= 0) errors[name] = t('positive')
    }
    if (kind === 'count') {
      const value = n.num(name)
      if (!Number.isInteger(value) || value < 2) errors[name] = t('installmentCount')
    }
    if (kind === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(raw)) errors[name] = t('invalidDate')
  }
  return Object.keys(errors).length > 0 ? errors : null
}

/** The message of one field check written inline in an action rather than as a rule. */
export async function fieldError(key: keyof Messages['actions']['fields']): Promise<string> {
  return (await getTranslations('actions.fields'))(key)
}

/**
 * The periodicity travels as one field ("month:3"), because the interface asks
 * it as one question ("tous les 3 mois") rather than as a unit and a multiple
 * to combine.
 */
export function period(formData: FormData): { periodUnit: PeriodUnit; periodCount: number } | null {
  const [unit, count] = str(formData, 'period').split(':')
  if (!/^(week|month|year)$/.test(unit ?? '') || !Number.isInteger(Number(count)) || Number(count) < 1)
    return null
  return { periodUnit: unit as PeriodUnit, periodCount: Number(count) }
}

export async function requireUserId(): Promise<string> {
  const session = await auth.api.getSession({ headers: await headers() })
  if (!session) redirect('/login')
  return session.user.id
}

/**
 * What a refused gesture says to the person in front of the screen. The domain
 * throws a code and an English sentence for the log; the `errors` catalog turns
 * that code into a sentence in the language of the interface, once, for every
 * action of the app.
 *
 * A code with no sentence there falls back to the domain's own message, which
 * is readable but written for whoever reads the code: a gesture the interface
 * offers deserves a sentence written for its user, and a test holds that line.
 */
export async function refusal(e: unknown): Promise<string> {
  return (await refused(e)).message
}

/** The same with its code, for a screen that carries it beside the sentence. */
export async function refused(e: unknown): Promise<Refused> {
  const t = await getTranslations('errors')
  if (e instanceof Refusal) return { code: e.code, message: t(e.code, await written(e.values)) }
  if (e instanceof DomainError) {
    const code = e.code as keyof Messages['errors']
    return { code, message: t.has(code) ? t(code, await written(e.values)) : e.message }
  }
  if ((e as { code?: string }).code === '23505') return { code: 'duplicateName', message: t('duplicateName') }
  throw e
}

/** A refusal states its days as they are stored; its sentence writes them as the screens do. */
async function written(values: Readonly<Record<string, string>>): Promise<Record<string, string>> {
  const format = await getFormat()
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      name,
      /^\d{4}-\d{2}-\d{2}$/.test(value) ? format.date(value) : value,
    ]),
  )
}

/**
 * The numbers of a form, read in the language of the request. Amounts arrive
 * as a machine value ("2000.5") from AmountInput; the plain decimal fields send
 * what was typed, grouped and marked the way the language writes numbers
 * ("2 000,50" in French, "2,000.50" in English). The separators come from Intl,
 * so a language added later brings its own. Spaces are dropped whatever the
 * language, and a typed point still reads as a decimal mark where the language
 * marks decimals with a comma.
 */
export interface Numbers {
  /** A number as typed or posted; NaN when it is not one. */
  parse(raw: string): number
  num(key: string): number
  /** An amount left empty is an absence, not a zero. */
  optNum(key: string): number | undefined
  /**
   * The same as the plain decimal text the application layer takes, digit for
   * digit as typed. What is not a number comes back as it was read, for the
   * gesture to refuse under its own code.
   */
  text(raw: string): string
  amount(key: string): string
  optAmount(key: string): string | undefined
}

const PLAIN_DECIMAL = /^-?(0|[1-9]\d*)(\.\d+)?$/

export async function numbersOf(formData: FormData): Promise<Numbers> {
  const parts = new Intl.NumberFormat(INTL_LOCALE[await getLocale()]).formatToParts(1234.5)
  const group = parts.find((part) => part.type === 'group')?.value ?? ''
  const decimal = parts.find((part) => part.type === 'decimal')?.value ?? '.'
  const read = (raw: string) => {
    const text = raw.replace(/[\s\u202f\u00a0]/g, '')
    return (group ? text.replaceAll(group, '') : text).replace(decimal, '.')
  }
  const parse = (raw: string) => Number(read(raw))
  const text = (raw: string) => {
    const said = read(raw)
    if (said === '' || PLAIN_DECIMAL.test(said)) return said
    // Written another way, such as ".5" or "007".
    const value = Number(said)
    return Number.isFinite(value) ? decimalText(value) : said
  }
  const num = (key: string) => parse(String(formData.get(key) ?? ''))
  const amount = (key: string) => text(str(formData, key))
  const unlessEmpty =
    <T>(of: (key: string) => T) =>
    (key: string) =>
      opt(formData, key) === undefined ? undefined : of(key)
  return { parse, num, optNum: unlessEmpty(num), text, amount, optAmount: unlessEmpty(amount) }
}

export function str(formData: FormData, key: string): string {
  return String(formData.get(key) ?? '').trim()
}

export function opt(formData: FormData, key: string): string | undefined {
  const v = str(formData, key)
  return v === '' ? undefined : v
}

/** Optional percentages: empty is "not stated", anything else stays within 0 and 100. */
export async function checkRates(
  formData: FormData,
  names: string[],
): Promise<Record<string, string> | null> {
  const n = await numbersOf(formData)
  const t = await getTranslations('actions.fields')
  const errors: Record<string, string> = {}
  for (const name of names) {
    if (opt(formData, name) === undefined) continue
    const value = n.num(name)
    if (!(value >= 0 && value <= 100)) errors[name] = t('percentage')
  }
  return Object.keys(errors).length > 0 ? errors : null
}

/**
 * UI actor entry: the field autocompletes on existing names and aliases, so a
 * non-matching name typed here is a deliberate new actor, not a typo to guard
 * against (the MCP flow, blind, stays strict with suggestions instead).
 */
export async function actorIdFromName(userId: string, name: string): Promise<string> {
  const context = await contextFor(userId)
  const [known] = (await listActors(context, { name })).actors
  return (known ?? (await createActor(context, { name }))).id
}

/**
 * The shares a panel states, one row each: who by name, the euros its share
 * fields settled on, and on a financing whether it is owed on the total. A
 * row left blank states nothing; one with an amount and no name is refused
 * like any share without its debtor. Undefined when the block was not
 * offered, an empty list when every row was removed: the service then drops
 * the shares there were.
 */
export async function sharesOf(
  userId: string,
  formData: FormData,
  n: Awaited<ReturnType<typeof numbersOf>>,
): Promise<{ debtorActorId: string; amount: number; perOccurrence: boolean }[] | undefined> {
  if (formData.get('sharesField') === null) return undefined
  const amounts = formData.getAll('shareAmount').map(String)
  const totals = formData.getAll('shareOnTotal').map(String)
  const shares = []
  for (const [index, raw] of formData.getAll('shareDebtor').entries()) {
    const name = String(raw).trim()
    const amount = (amounts[index] ?? '').trim()
    if (!name && !amount) continue
    if (!name) throw new DomainError('advance_needs_actor', 'A share needs the actor who owes it')
    shares.push({
      debtorActorId: await actorIdFromName(userId, name),
      amount: amount ? n.parse(amount) : Number.NaN,
      perOccurrence: totals[index] !== '1',
    })
  }
  return shares
}

/**
 * Every declaration moves a balance, a total or a due date, so every view is
 * stale afterwards. Listing the routes beats revalidating a tag per entity for
 * an app of this size: but it does have to list them all.
 */
export function refreshAll() {
  for (const path of [
    '/',
    '/movements',
    '/analysis',
    '/recurring-expenses',
    '/recurring-income',
    '/accounts',
    '/investments',
    '/activity',
    '/settings',
  ])
    revalidatePath(path)
}

/**
 * Where to send an error that cannot be shown in place (actions returning
 * void, submitted from a plain form). The caller passes its own pathname, so
 * the same action serves the pages that share these forms.
 */
export function errorRedirect(formData: FormData, message: string): never {
  const back = returnPath(str(formData, 'back'), '/recurring-expenses')
  redirect(`${back}${back.includes('?') ? '&' : '?'}error=${encodeURIComponent(message)}`)
}

/**
 * The schedule as edited line by line, or undefined when the editor was left
 * closed. Dates and amounts arrive as parallel lists in contractual order,
 * which is the order the rows were rendered in. `parse` decides what an amount
 * is given as.
 */
export function scheduleFrom<T>(
  formData: FormData,
  { parse }: { parse(raw: string): T },
): { dueOn: string; amount: T }[] | undefined {
  const dates = formData.getAll('installmentDueOn').map(String)
  const amounts = formData.getAll('installmentAmount').map(String)
  if (dates.length === 0 || dates.length !== amounts.length) return undefined
  return dates.map((dueOn, index) => ({ dueOn, amount: parse(amounts[index]!) }))
}
