import { add, amountOf, type CalendarDate, compare, decimalText, proportion, subtract } from '@abacus/kernel'
import { NOTHING, read, wholeCents } from './cents.ts'

/**
 * Where a claim stands, and what a share comes to while it is typed. Nothing
 * here reaches the database, so a component running in the browser can import it.
 */

/** Every value the `advances` filter of the movements takes: the three states of a claim, and the refunds. */
export const ADVANCE_FILTERS = ['open', 'settled', 'written_off', 'refunds'] as const
export type AdvanceFilter = (typeof ADVANCE_FILTERS)[number]

export type ClaimState = Exclude<AdvanceFilter, 'refunds'>

/** Where one share stands: back in full settles it, even when it was also closed. */
export function shareState(s: { amount: string; refunded: string; closed: boolean }): ClaimState {
  if (compare(read(s.refunded), read(s.amount)) >= 0) return 'settled'
  return s.closed ? 'written_off' : 'open'
}

/**
 * Where an expense stands across its shares: open while anyone still owes,
 * written off when someone stopped short and nobody owes any more, settled once
 * every share is back. Null when nobody was to pay any of it back.
 */
export function claimState(shares: readonly Parameters<typeof shareState>[0][]): ClaimState | null {
  if (shares.length === 0) return null
  const states = shares.map(shareState)
  if (states.includes('open')) return 'open'
  return states.includes('written_off') ? 'written_off' : 'settled'
}

/**
 * Reads the plan of a share against its refunds, in total and never line by
 * line: a debtor who pays two lines at once, or half of one, is not matched to
 * any of them, the money covers the plan from its first line on.
 *
 * `nextDue` is the first line not covered yet, with what is left of it, and
 * `late` what was expected by today and has not come back: "0.00" when on time.
 * A share written off or back in full expects nothing more, and one without a
 * plan is never late, since nobody said when.
 */
export function shareProgress(
  share: Parameters<typeof shareState>[0],
  plan: readonly { dueOn: CalendarDate; amount: string }[],
  today: CalendarDate,
): { nextDue: { dueOn: CalendarDate; amount: string } | null; late: string } {
  if (shareState(share) !== 'open') return { nextDue: null, late: amountOf(NOTHING) }
  const back = read(share.refunded)
  let planned = NOTHING
  let expected = NOTHING
  let nextDue: { dueOn: CalendarDate; amount: string } | null = null
  for (const { dueOn, amount } of plan) {
    planned = add(planned, read(amount))
    if (dueOn <= today) expected = planned
    if (!nextDue && compare(planned, back) > 0) nextDue = { dueOn, amount: amountOf(subtract(planned, back)) }
  }
  return { nextDue, late: amountOf(compare(expected, back) > 0 ? subtract(expected, back) : NOTHING) }
}

/** What a field holds, in whole cents; null while it is no number, or one no amount can be. */
function typedCents(typed: string): number | null {
  const value = typed.trim() === '' ? Number.NaN : Number(typed)
  if (!Number.isFinite(value)) return null
  const cents = wholeCents(read(decimalText(value)))
  return Number.isSafeInteger(cents) ? cents : null
}

/**
 * The share a percentage of an amount comes to, rounded once, to the cent: what
 * is shown while it is typed is what gets recorded. Null while either is no
 * number, or the amount is not above zero.
 */
export function shareFromPercent(total: string, percent: number): string | null {
  const cents = typedCents(total)
  if (cents === null || cents <= 0 || !Number.isFinite(percent)) return null
  // The percentage is what may have decimals: it is multiplied by the cents, over 100 × 100.
  return amountOf(proportion(read(decimalText(percent)), cents, 10_000))
}

/** The other way round: the percentage of an amount its share makes, not rounded. Null in the same cases. */
export function percentOfShare(total: string, share: string): number | null {
  const [whole, part] = [typedCents(total), typedCents(share)]
  if (whole === null || whole <= 0 || part === null) return null
  return (part * 100) / whole
}
