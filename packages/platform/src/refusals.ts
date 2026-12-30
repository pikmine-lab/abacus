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
  'bad_day',
  'bad_month',
  'bad_cursor',
  'note_too_long',
  'advance_needs_amount',
  'advance_amount_invalid',
  'account_not_found',
  'account_exists',
  'account_closed',
  'account_has_operations',
  'opening_needs_its_day',
  'actor_not_found',
  'actor_unknown',
  'actor_exists',
  'alias_taken',
  'merge_self',
  'merge_shares_overlap',
  'category_not_found',
  'category_exists',
  'card_not_found',
  'card_exists',
  'card_in_use',
  'card_needs_payment_account',
  'card_expired',
  'card_other_account',
  'bad_card_day',
  'bad_card_shift',
  'deferred_needs_schedule',
  'schedule_on_immediate',
  'statement_not_found',
  'statement_debit_ahead',
  'statement_debit_before_cut_off',
  'movement_not_found',
  'refunded_movement',
  'bad_source',
  'bad_target',
  'no_owned_account',
  'transfer_stays_eur',
  'needless_eur_amount',
  'transfer_has_no_category',
  'transfer_has_no_accrual',
  'transfer_has_no_card',
  'transfer_is_never_ghost',
  'transfer_has_no_vat',
  'check_not_found',
  'check_already_settled',
  'no_gap',
  'activity_not_found',
  'activity_closed',
  'bad_rate',
  'vat_needs_registered_activity',
  'vat_outside_amount',
  'commitment_not_found',
  'commitment_over',
  'reserve_is_income',
  'reserve_or_refund',
  'reserve_has_no_card',
  'reserve_has_no_invoice',
  'reserve_needs_expense',
  'invoice_not_found',
  'invoice_needs_income',
  'invoice_other_client',
  'invoice_other_activity',
  'invoice_cancelled',
  'invoice_currency_mismatch',
  'invoice_overpaid',
  'claim_not_found',
  'claim_is_a_rule',
  'not_an_advance',
  'advance_needs_actor',
  'advance_is_expense',
  'advance_amount_too_large',
  'advance_has_refund',
  'advance_below_refunds',
  'advance_settled',
  'share_debtor_repeated',
  'share_has_schedule',
  'refund_is_income',
  'refund_has_no_card',
  'refund_other_debtor',
  'refund_above_share',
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
