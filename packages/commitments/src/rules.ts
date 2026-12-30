import {
  amountOf,
  type CalendarDate,
  compare,
  currency,
  type Money,
  money,
  type PeriodUnit,
  round,
} from '@abacus/kernel'
import { accountOf, cardOf, NOTE_MAX_LENGTH, type RateLookup } from '@abacus/ledger'
import { type Executor, Refusal } from '@abacus/platform'
import type { Commitment } from './rows.ts'
import { PERIOD_UNITS } from './vocabulary.ts'

/*
 * What a commitment may hold, for the gestures that declare one and those that
 * correct it. index.ts does not export this file.
 */

/** Every amount is kept to the cent, whatever the decimals of its currency. */
export const CENTS = currency('EUR')

const PLAIN_DECIMAL = /^-?\d+(\.\d+)?$/
const ZERO = money('0', CENTS)
/** The first amount too long for its column, which keeps ten digits before the point. */
const TOO_LARGE = money('10000000000', CENTS)

/** An amount as it was given, rounded once. Whether it can be kept is judged by `kept`. */
export function toCents(amount: string): Money {
  if (!PLAIN_DECIMAL.test(amount)) throw new Refusal('bad_amount', 'An amount is written in plain decimals')
  return round(money(amount, CENTS))
}

/** An amount as its column keeps it. Refuses with `bad_amount` one that rounds to nothing, or too large. */
export function kept(cents: Money): string {
  if (compare(cents, ZERO) <= 0) throw new Refusal('bad_amount', 'An amount is at least a cent, once rounded')
  if (compare(cents, TOO_LARGE) >= 0)
    throw new Refusal('bad_amount', 'An amount has ten digits at most before its decimals')
  return amountOf(cents)
}

/**
 * The code a commitment bills in. A foreign one asks for its rate of the day,
 * which refuses a code nobody quotes: the forecasts convert at it before the
 * first occurrence.
 */
export function billingCurrency(code: string | undefined, today: CalendarDate, rates: RateLookup): string {
  const billed = (code ?? 'EUR').toUpperCase()
  if (billed !== 'EUR') rates(billed, today)
  return billed
}

export function requirePeriodUnit(unit: PeriodUnit): void {
  if (!PERIOD_UNITS.includes(unit))
    throw new Refusal('bad_period', `"${unit}" is not a week, a month or a year`)
}

export function requirePeriodCount(count: number): void {
  if (!Number.isInteger(count) || count < 1)
    throw new Refusal('bad_period', `${count} is not a whole number of periods, one or more`)
}

/** A note in the characters a person counts: an emoji is one. Refuses with `note_too_long`. */
export function requireNote(note: string): void {
  if ([...note].length > NOTE_MAX_LENGTH)
    throw new Refusal('note_too_long', `A note holds ${NOTE_MAX_LENGTH} characters at most`)
}

/**
 * The account a plan feeds. Only an investment one carries the purchase its
 * occurrences write, and a closed one carries nothing.
 */
export async function requireInvestmentAccount(sql: Executor, userId: string, id: string): Promise<void> {
  const account = await accountOf(sql, userId, id)
  if (account.behavior !== 'investment')
    throw new Refusal(
      'not_an_investment_account',
      `"${account.name}" is not an investment account: a scheduled placement can only feed one`,
    )
  if (account.closedOn)
    throw new Refusal('account_closed', `"${account.name}" is closed: reopen it before writing to it`)
}

/**
 * The card a commitment is billed to. Only an expense has one: an income is not
 * paid with a card, and a plan moves money between two accounts. The card debits
 * the account the commitment hits today: after a later move, an occurrence that
 * lands on another account is paid without it.
 */
export async function requireCardFor(
  sql: Executor,
  userId: string,
  cardId: string,
  { kind, direction, accountId }: Pick<Commitment, 'kind' | 'direction' | 'accountId'>,
): Promise<void> {
  if (kind === 'investment_plan' || direction !== 'outgoing')
    throw new Refusal(
      'card_needs_expense',
      'Only an outgoing subscription or a financing is billed to a card',
    )
  const card = await cardOf(sql, userId, cardId)
  if (card.accountId !== accountId)
    throw new Refusal(
      'card_other_account',
      `Card "${card.name}" debits another account than this commitment's`,
    )
}

export const sameAccount = () =>
  new Refusal('same_account', 'A placement moves money from one account to another: those two are the same')
