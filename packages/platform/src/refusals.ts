/**
 * Every reason abacus refuses something, by a code that never changes with the
 * wording. Each interface has a text of its own for each code: adding one here
 * fails its tests until the text is written.
 */
export const REFUSAL_CODES = [
  'unauthenticated',
  'invalid_input',
  'invalid_time_zone',
  'bad_currency',
  'no_exchange_rate',
  'rate_not_read',
  'bad_amount',
  'bad_month',
  'note_too_long',
  'advance_needs_amount',
  'advance_amount_invalid',
] as const

export type RefusalCode = (typeof REFUSAL_CODES)[number]

/**
 * What was asked cannot be done, for a reason the person can act on. The
 * message is for developers: interfaces show their own text for the code.
 */
export class Refusal extends Error {
  readonly code: RefusalCode

  constructor(code: RefusalCode, message: string) {
    super(message)
    this.name = 'Refusal'
    this.code = code
  }
}
