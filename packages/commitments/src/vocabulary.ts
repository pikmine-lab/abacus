import type { SortChoice, SortFields } from '@abacus/platform/sort'

/**
 * The closed values of the commitments, their bounds, how their lists are
 * ordered and what a payment plan comes to. Nothing here reaches the database,
 * so a component running in the browser can import it.
 */
export { addPeriod, type PeriodUnit } from '@abacus/kernel'
export { defaultSchedule, scheduleTotals } from './plan.ts'

/**
 * What a commitment is: a payment that comes back until it is cancelled, one
 * that ends with its schedule, or money moved into an investment account.
 */
export const COMMITMENT_KINDS = ['subscription', 'financing', 'investment_plan'] as const
export type CommitmentKind = (typeof COMMITMENT_KINDS)[number]

/** Whether the money leaves or comes in. Only a subscription can come in: a salary, a rent received. */
export const DIRECTIONS = ['outgoing', 'incoming'] as const
export type Direction = (typeof DIRECTIONS)[number]

/** What the time between two occurrences is counted in. */
export const PERIOD_UNITS = ['week', 'month', 'year'] as const

/** What the person makes of a subscription: `reducible` and `to_cancel` are what they could save. */
export const JUDGMENTS = ['essential', 'reducible', 'to_cancel'] as const
export type Judgment = (typeof JUDGMENTS)[number]

/** The longest name of a commitment, in characters. */
export const MAX_LABEL_LENGTH = 200

/** The most weeks, months or years between two occurrences. */
export const MAX_PERIODS = 120

/** The most lines in the schedule of a financing: thirty years of weekly payments. */
export const MAX_INSTALLMENTS = 1600

/** What a list of commitments can be sorted on. */
export type CommitmentSortField = 'label' | 'amount' | 'monthly' | 'next' | 'remaining'
export type CommitmentSort = SortChoice<CommitmentSortField>

export const COMMITMENT_SORTS: SortFields<CommitmentSortField> = {
  label: 'asc',
  amount: 'desc',
  monthly: 'desc',
  // Soonest first: a due date is read as what comes next, not as a ranking.
  next: 'asc',
  remaining: 'desc',
}

export const DEFAULT_COMMITMENT_SORT: CommitmentSort = { field: 'monthly', direction: 'desc' }

/**
 * A financing is read by what falls next, which is how a plan is followed: its
 * cost is known from the day it was signed, its calendar is what moves.
 */
export const DEFAULT_FINANCING_SORT: CommitmentSort = { field: 'next', direction: 'asc' }
