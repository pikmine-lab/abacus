import type { RefusalCode } from '@abacus/application'
import {
  MAX_INSTALLMENTS,
  MAX_LABEL_LENGTH,
  MAX_PERIODS,
  NOTE_MAX_LENGTH,
} from '@abacus/application/vocabulary'

/**
 * What the AI reads when abacus refuses, one text per code: the only place the
 * MCP server words a refusal. Each says what to do next, since the text is all
 * the AI has to go by.
 */
export const REFUSALS: Readonly<Record<RefusalCode, string>> = {
  unauthenticated:
    'This request is tied to nobody, so there is nothing to read or change. Ask the user to connect abacus again in their AI client.',
  invalid_input:
    "A value is missing, too long or not one of those accepted. Check each parameter against this tool's description, then retry.",
  invalid_time_zone:
    'That is not a time zone. Pass an IANA name, a region and a city such as Europe/Paris or America/New_York, or UTC: an offset such as UTC+2 is refused, since it follows the clock changes of no place. Ask the user which city they live by rather than guessing. Nothing was changed.',
  bad_currency: 'A currency is a three-letter ISO 4217 code other than EUR: USD, GBP, CHF…',
  no_exchange_rate:
    'No rate is known for that currency on that date. Check the ISO code (USD, GBP…); if it is right, ask the user for the euros the bank moved and pass them as eurAmount.',
  rate_not_read:
    'What this works on kept changing while its exchange rate was being read, so nothing was written. Read it again before retrying (list_commitments, list_movements or list_invoices): the next occurrence may no longer be the one the user meant. The rate itself is not in question, so do not ask them for euros.',
  bad_amount:
    'An amount is always positive, worth at least one euro cent once converted and rounded, and has ten digits at most before its decimals. Check the amount and its currency. An investment operation states its amount, or a unit price with its quantity.',
  bad_day:
    'That day is not in the calendar. A day is written YYYY-MM-DD (2026-08-31) and has to exist: February has no 31st. Ask the user for the right one rather than guessing it.',
  bad_month:
    'A month is written YYYY-MM (2026-08). Pass the month the movement is about, not a description of it.',
  bad_cursor:
    'That is not a place in this list. Pass next back exactly as the last answer gave it, with the same sortBy and direction, or leave after out to start again from the first page.',
  note_too_long: `A note holds ${NOTE_MAX_LENGTH} characters at most`,
  bad_label: `The name of a commitment holds 1 to ${MAX_LABEL_LENGTH} characters. Shorten it and retry.`,
  bad_period: `The time between two occurrences is a whole number of weeks, months or years, from 1 to ${MAX_PERIODS}. Check periodUnit and periodCount with the user.`,
  bad_count: 'A plan has a whole, positive number of payments.',
  advance_needs_amount:
    'Each share in expectedRefunds says how much that person owes back. Ask the user for it if it was not stated, rather than assuming an even split or the whole expense.',
  advance_amount_invalid: 'The amount expected back must be a positive number of euros.',
  account_not_found:
    'No such account for this user. Get the current names from manage_accounts with action list, and create it there if it was never declared.',
  account_exists:
    'An account already uses that name. Reuse it, or pick another: two accounts cannot share one.',
  account_closed:
    'This account is closed at that date, so nothing is declared on it afterwards and no activity starts living on it. Check the movement date or the targeted account; reopen it with manage_accounts if it was closed by mistake.',
  account_has_operations:
    'This account holds investment operations, which only an investment account can hold: its behavior cannot change. Everything else about it still corrects.',
  account_has_plans:
    'A scheduled placement feeds this account, running or cancelled, so it stays an investment account: what the placement buys lands on it. Everything else about it can change. For an account of another kind, declare a new one.',
  opening_needs_its_day:
    'An opening balance needs the day the account opened: that is the day it starts counting',
  actor_not_found:
    'No such actor for this user. Get the current names from manage_actors with action list: one that was merged answers to the name of the actor that was kept.',
  actor_unknown:
    'No actor has that name, not even as an alias. Look for a close one with manage_actors, action list, and record this name as an alias of it; if it really is someone new, retry with createUnknownActors: true.',
  actor_exists:
    'This name or alias already resolves to an existing actor: reuse it instead of creating a duplicate.',
  alias_taken: 'This alias already resolves to an actor: pick another one or merge the actors.',
  merge_self: 'An actor cannot be merged into itself.',
  merge_shares_overlap:
    'Both actors owe a share of the same advance, so merging them would make one person owe twice on it. Ask the user what that person owes in total, restate it as one share, then merge.',
  category_not_found:
    'No such category for this user. Get the current names from manage_categories with action list, and create it there if needed; never guess a close one.',
  category_exists: 'A category already uses that name. Reuse it instead of creating a variant of it.',
  card_not_found:
    'No such card for this user. Get the current names from manage_cards with action list, or leave card out when the account was debited directly.',
  card_exists: 'A card already uses that name: pick another one, or update the existing card.',
  card_in_use:
    'Something was paid with this card, so it stays: its account cannot change and it cannot be deleted. A card on another account is a new card (manage_cards create); an old one simply keeps its expiry.',
  card_needs_payment_account:
    'A card debits a current account (behavior payment), never a savings or an investment one: name the current account the card belongs to.',
  card_expired:
    'The card had expired on that date. If it was renewed, update its expiry with manage_cards (update, expiry) and retry; otherwise the purchase was paid with another card or debited directly. A subscription or a financing billed to it changes card with update_commitment.',
  card_other_account:
    'That card debits another account: pass the account the card debits (manage_cards list shows it), or leave card out if this account was debited directly.',
  bad_card_day: "That is not a day of the month: give 1 to 31 (31 is the month's end)",
  bad_card_shift: 'That is not a weekend rule: none, previous or next',
  deferred_needs_schedule:
    'A deferred-debit card needs its whole schedule: cutOffDay, cutOffShift, debitDay and debitShift. Ask the user what their bank states, never guess it.',
  schedule_on_immediate:
    'An immediate-debit card debits each purchase on its day: drop cutOffDay, cutOffShift, debitDay and debitShift, or declare the card deferred.',
  statement_not_found:
    'No such card statement for this user. Get the current ones from manage_card_statements with action list: a statement goes once no purchase sits on it.',
  statement_debit_ahead: 'That day has not come yet: a statement is validated once the bank has debited it',
  statement_debit_before_cut_off:
    'A statement cannot be debited before the day that closes its cycle. Check the day with the user.',
  movement_not_found:
    'No such movement for this user. Get a current id from list_movements: an id from an earlier answer may already be gone.',
  refunded_movement:
    'Another movement refunds this one, so deleting it would leave that refund pointing at nothing. Delete the refund first, or correct this movement instead.',
  bad_source: 'A movement needs exactly one source: an owned account or an external actor, never both.',
  bad_target: 'A movement needs exactly one target: an owned account or an external actor, never both.',
  no_owned_account:
    "A movement must touch at least one of the user's own accounts. Actor-to-actor is not something this app records.",
  transfer_stays_eur:
    'A transfer between two owned accounts moves euros: declare it in euros, without a currency.',
  needless_eur_amount:
    'eurAmount only goes with a foreign currency: the amount is already in euros, so drop one of the two.',
  transfer_has_no_category:
    'An internal transfer never carries a category: drop it, categories only apply to expenses and incomes.',
  transfer_has_no_accrual:
    'An internal transfer enters no period total, so it is about no month: drop month. Only an expense or an income can be attached to another month.',
  transfer_has_no_card:
    'A card pays a merchant or is credited a merchant refund: it never moves money between two owned accounts. Drop card on a transfer.',
  transfer_is_never_ghost:
    'An internal transfer already counts in no analysis: drop ghost. Only an expense or an income can be left out of one.',
  transfer_has_no_vat:
    'An internal transfer carries no VAT, as it carries no category: drop vatAmount. Money moving between two owned accounts buys nothing.',
  check_not_found:
    'No such balance check for this user. Get a current id from manage_balance_checks with action list.',
  check_already_settled:
    'An adjustment already settles this check. Correct or delete that movement with fix_movement, or correct the check itself with manage_balance_checks.',
  no_gap: 'This balance check has no gap: nothing to settle.',
  activity_not_found:
    'No such activity for this user. Get the current names from manage_activities with action list, and create it there if intended.',
  activity_closed:
    'This activity is closed at that date: a movement or an invoice dated after the closure belongs to the activity that followed it, one dated before still records here. Check the date, name the right activity (or activity: "none"), or reopen it with manage_activities if it was closed by mistake.',
  bad_rate: 'A rate is a percentage between 0 and 100.',
  vat_needs_registered_activity:
    'Only a movement of a VAT-registered business activity states the VAT inside it: anywhere else no return would ever reclaim it. Name that activity, or drop vatAmount.',
  vat_outside_amount:
    'The VAT is inside the amount, not on top of it, so vatAmount cannot exceed it. Pass the amount actually paid, VAT included, and the VAT part of it.',
  commitment_not_found: 'No such commitment for this user. Get the current ones from list_commitments.',
  commitment_over:
    'This commitment is over (cancelled, or a financing paid off): nothing will draw on this money any more. Declare it as a plain income, or ask the user which running commitment it was for.',
  already_cancelled: 'This commitment is already cancelled.',
  cancelled: 'This commitment is cancelled: there is no occurrence left to confirm.',
  financing_settled: 'Every installment of this financing is already paid: it is settled.',
  occurrence_settled:
    'That occurrence is already settled, so nothing was written: it was confirmed or skipped in the meantime. Call list_commitments for the next one due, and ask the user before settling it: it is another payment.',
  occurrence_not_next:
    'An older occurrence of this commitment is still waiting, and they are settled in order. Call list_commitments for the one due next, and ask the user whether it was paid (confirm) or, on a subscription or a placement, did not happen (skip).',
  cannot_skip_financing:
    'A financing installment cannot be skipped: it is owed. Confirm it when it is paid, or cancel the financing if the plan ended early.',
  financing_needs_amount: 'A financing needs its total amount (totalAmount) over N installments.',
  financing_price_is_its_schedule:
    'The amount of a financing follows its schedule, so it has no price of its own to change. Revise the lines with manage_financing_schedule (action show, then revise).',
  financing_keeps_currency:
    'A financing plan is written in its currency for its whole life. To change it, the honest way is to close this financing and declare the new plan.',
  financing_has_no_lock_in:
    'A financing ends at its last installment, so it has no lock-in date. A lock-in period only makes sense on a subscription.',
  not_a_financing:
    'Only a financing carries a written schedule. A subscription is open-ended: change its amount with manage_subscription.',
  not_a_subscription: 'Only subscriptions carry a judgment (essential / reducible / to_cancel).',
  schedule_empty:
    'A revision cannot leave a financing without a single installment. To end it early, either revise it down to the installments that remain owed, or cancel it with manage_subscription.',
  schedule_sum_mismatch:
    'The plan does not add up to what is owed: the total of a financing, or the amount of a claim. Fix one or the other: a plan that does not sum to it would make the remaining due, or the lateness of a claim, wrong.',
  schedule_length_mismatch:
    'The schedule you passed has a different number of installments than installmentsTotal: make them match.',
  schedule_too_long: `A schedule holds ${MAX_INSTALLMENTS} lines at most, that of a financing as the plan of a claim. Check the number with the user.`,
  installment_not_found:
    'No installment with that id in this financing. Call manage_financing_schedule with action show to get the current ids: they change when a line is dropped.',
  installment_repeated:
    'The same installment id appears twice in the revision. Each line of the plan is one installment: use one entry per installment, and omit the id to add a new one.',
  not_a_placement:
    'Only a scheduled placement feeds an investment account and buys an asset: asset and targetAccount do not apply to this commitment.',
  placement_has_no_actor:
    'A scheduled placement pays nobody: it is an internal transfer, so it carries no actor, no category and no lock-in date. Drop those fields.',
  plan_stays_eur:
    'A scheduled placement stays in euros: it is a transfer between two accounts of the user. Drop the currency and pass the euros that leave the account.',
  same_account:
    'A placement moves money between two different accounts of the user: the one it leaves and the investment account it feeds. Those two are the same here.',
  needs_quantity:
    'A buy or a sell needs the quantity it moved, not just the amount, and confirming a scheduled placement needs it too: it writes the purchase its transfer funded. Ask the user for the units the broker states, and never work them out from a price: the order executed at an intraday price, so a quantity computed from a daily close would set a wrong average cost for as long as the holding is held.',
  not_an_investment_account:
    'Only an investment account carries operations, so only one can be bought inside or fed by a scheduled placement. Money reaching or leaving that account is a plain movement (declare_movements); what happens inside it is an operation. Check the account name, or declare it with behavior investment.',
  card_needs_expense:
    'Only an expense is billed to a card, an outgoing subscription or a financing: a revenue is not paid by card, and a placement is a transfer between two accounts.',
  refund_share_above_price:
    'The subscription carries shares paid back on each occurrence, and the new price would be below them. Lower them first with update_commitment (expectedRefunds), or drop them, then change the price.',
  refund_share_keeps_currency:
    'The shares paid back on each occurrence are stated in the current billing currency. Drop or restate them with update_commitment before changing the currency, then set them again in the new one.',
  claim_needs_financing:
    'Only a financing has a total to owe: on a subscription, every share is a part of each occurrence. Drop onTotal.',
  claim_needs_eur:
    'A claim on the total of a financing is in euros, and this plan is in another currency: share it per instalment instead (drop onTotal).',
  asset_not_found:
    'No such asset for this user. Get the current names from manage_assets with action list, and declare it there if it was never declared.',
  asset_exists:
    'That name is taken, or that instrument is already held under another name. Reuse it: one instrument held twice would split the position in half.',
  nature_comes_from_source:
    'A quoted asset is typed by its price source: leave the nature out, or drop the source',
  asset_has_operations:
    'This asset carries operations, so it is part of the history: forgetting it would take a position and its cost with it. Delete its operations with fix_investment_operation first, or keep it.',
  asset_has_plans:
    'A scheduled placement buys this asset and keeps it, whether it still runs or was cancelled: the asset is part of its history. Cancelling the placement would not free it, so keep the asset.',
  asset_is_quoted:
    'This asset follows a price source, so its price comes from the market: a hand-typed one would be a second answer to the same question. Only an asset declared without a source takes set_price.',
  amount_or_unit_price:
    'An operation carries either a total amount or a unit price, not both: passing both would state two different totals. Pick the one the user actually gave.',
  no_operations: 'There is nothing to record: pass at least one operation.',
  unexpected_quantity: 'Only a buy or a sell moves a quantity. A dividend and a fee are amounts alone.',
  needs_asset: 'This operation is about an asset: name the one it concerns.',
  oversold:
    'That would sell more than the account holds on that date. Check the quantity, the date, and the account: a holding bought on one account cannot be sold from another, nor before it was bought.',
  operation_not_found:
    'No such operation for this user. Get a current id from list_investment_operations: an id from an earlier answer may already be gone.',
  reserve_is_income:
    "Only an income is received for a commitment: money from someone into one of the user's accounts. Declare it as an income, or drop forCommitment.",
  reserve_or_refund:
    "An income either pays back a claim (refundsMovementId, claimId) or feeds a commitment's reserve (forCommitment), never both: ask the user which one it is. Money someone owed is a claim; money given ahead to cover the coming occurrences is a reserve.",
  reserve_has_no_card: 'Money received for a commitment lands on an account, never on a card: drop the card.',
  reserve_has_no_invoice:
    "An income paying an invoice is earned by the activity: it does not feed a commitment's reserve. Drop forCommitment or the invoice.",
  reserve_needs_expense:
    'Only an outgoing subscription or a financing has occurrences to draw on a reserve: a recurring income or a scheduled placement does not. Check the commitment with list_commitments.',
  invoice_not_found: 'No such invoice for this user. Get the current ones from list_invoices.',
  invoice_needs_income:
    'Only an income (client → account) pays an invoice: an expense or a transfer cannot be linked to one.',
  invoice_other_client:
    'An invoice is paid by the client it was issued to, and this income comes from someone else. Check the actor, or the invoice.',
  invoice_other_activity:
    "An income paying an invoice belongs to the invoice's activity: drop activity, it is taken from the invoice.",
  invoice_cancelled:
    'This invoice is cancelled, so nothing is owed on it and no income pays it. Cancelled by mistake: declare it again with declare_invoices.',
  invoice_currency_mismatch:
    "An income paying an invoice is declared in the invoice's currency: pass that currency (and eurAmount when the bank statement shows the euros).",
  invoice_overpaid:
    'This income exceeds what is left to receive on the invoice. A partial payment is fine; more than the remainder is another invoice or a typo. list_invoices says the remainder.',
  claim_not_found:
    'No such claim for this user. Get a current claimId from list_outstanding_advances, or from the claims of an expense in list_movements.',
  claim_is_a_rule:
    'This is the share a commitment copies onto every occurrence, not a claim of its own: refund, write off or plan the claim of one occurrence instead, from list_outstanding_advances.',
  not_an_advance:
    'alreadyRefunded only goes with expectedRefunds: say who owes what of the expense, and their refunds are written with it.',
  advance_needs_actor: 'Each share in expectedRefunds names the actor who owes it (from).',
  advance_is_expense:
    'Only an expense can be advanced for someone: a transfer between owned accounts or an income cannot be owed back. On a commitment, only an outgoing subscription or a financing can be partly paid back. A refund pays back an expense, never an income.',
  advance_amount_too_large:
    'The shares owed back cannot add up to more than what was paid: the expense, the price of one occurrence, the total of a financing, or each of its instalments, counting what a claim on the total takes of it. Lower a share, or check the amounts with the user.',
  advance_has_refund:
    'A refund is already linked to a share this would drop. Drop that share by name with manage_claims remove, after telling the user its refunds become plain incomes, or keep the share in the list.',
  advance_below_refunds:
    'A share would be lower than what that person already paid back. Raise it, or correct the refund movement instead.',
  advance_settled:
    'This claim is already refunded in full: there is nothing left to bring back. Check list_outstanding_advances.',
  share_debtor_repeated:
    'The same actor appears twice among the shares: what one person owes on one thing is one share. Add the two amounts up into one.',
  share_has_schedule:
    'This claim has a repayment plan adding up to its amount. Restate the plan for the new amount with manage_claims plan, or drop it with drop_plan, then change the amount.',
  refund_is_income:
    "Only an income pays an advance back: money from the debtor into one of the user's accounts. Declare it as an income, or drop the refund link.",
  refund_has_no_card:
    'Whoever owed an advance pays it back to the account, never to the card that paid it: drop card on this refund.',
  refund_other_debtor:
    'A refund comes from the person whose share it pays back, and this income comes from someone else. Link it to the expense with refundsMovementId instead: it then pays the share of the actor it comes from, created if they owed nothing on it yet.',
  refund_above_share:
    'This refund would bring back more than the person owes on that share. Raise their share first (fix_movement expectedRefunds), or declare the excess as another income.',
}

/**
 * Refusals of the register whose own message is what the AI reads when they
 * come from packages/core or from a name resolution (resolve.ts): it says what
 * was looked for and what exists, which unblocks the call where the text above
 * could only send it looking.
 */
const SAID_BY_THEIR_MESSAGE: ReadonlySet<string> = new Set<RefusalCode>([
  'bad_amount',
  'note_too_long',
  'account_not_found',
  'opening_needs_its_day',
  'actor_not_found',
  'actor_unknown',
  'category_not_found',
  'card_not_found',
  'bad_card_day',
  'bad_card_shift',
  'statement_not_found',
  'statement_debit_ahead',
  'statement_debit_before_cut_off',
  'activity_not_found',
  'commitment_not_found',
  'invoice_not_found',
  'asset_not_found',
])

/**
 * Actionable guidance for the refusals that are still raised as domain errors.
 * One that is in the register reads its text there, and has none here.
 */
export const GUIDANCE: Readonly<Record<string, string>> = {
  ...Object.fromEntries(Object.entries(REFUSALS).filter(([code]) => !SAID_BY_THEIR_MESSAGE.has(code))),
  actor_has_no_activity:
    'This actor has no activity, so there is nothing to reattach its history to: attach one with update first.',
  activity_exists:
    'An activity already uses that name. Reuse it: activities partition the finances, duplicates defeat that.',
  activity_regime_fixed:
    'This activity carries rules or invoices, so its kind and revenue basis are fixed: an activity never changes regime. Close it on its last day (manage_activities, action close) and create the next one with the new settings.',
  activity_has_accounts:
    'This activity lives on accounts, which only a business activity does. If it really is an analysis dimension, let go of them in the same call (manage_activities, accounts: []) or before it.',
  activity_not_business:
    'Only a business activity lives on accounts, issues invoices, carries rules, inputs and thresholds, and has a statement; a personal one is an analysis dimension and nothing more. Check the activity name, or make it a business with manage_activities (kind: business).',
  vat_rate_needs_registration:
    'A default VAT rate only goes with vatRegistered: true. Pass both, or drop the rate.',
  activity_closes_before_start: 'The closing day is before the day the activity started: check both dates.',
  jurisdiction_not_found:
    'The catalog covers no such place. Call browse_regimes (action jurisdictions) for the ones it does; anywhere else, create the activity by hand and write its rules with manage_levies, citing the texts.',
  regime_model_not_found:
    'No regime model with that id. Call browse_regimes (action jurisdictions) for the ids, or walk the questionnaire (action questions), which answers with the models the answers still allow.',
  regime_answer_unknown:
    "That answer names no question of this jurisdiction, or no option of that question. Send back exactly the ids browse_regimes gives, and never an answer written in the user's own words.",
  regime_answers_incomplete:
    'The model reads an answer that has not been given. Keep walking browse_regimes (action questions) with the answers so far until it says done, and pass all of them: a rate or a threshold of this model is chosen by that answer.',
  regime_model_excluded:
    'The answers given rule this model out. Call browse_regimes (action questions) with them: it answers with the models they still allow.',
  levy_has_settlements:
    'An expense of the activity already settled this rule in its category: it is part of the history and cannot be deleted. Close it instead (action close with validTo), or supersede it if the values changed.',
  levy_referenced:
    'Another rule reads this one as its base, add-back or credit: deleting it would leave that rule reading nothing. Correct or delete the reading rule first, or close this one.',
  levy_settlement_category_taken:
    "Another live rule of this activity already files its settlements in that category over the same period, and one category cannot answer for two rules: each would read the other's expenses as its own payments. Give this rule a category of its own (manage_categories creates one). If it is that rule under new values, this is a supersede, not a create: supersede closes the current row the day before the new validity, so the category is free.",
  supersede_before_start:
    "supersede starts a new row after the current one: validFrom must be later than the current rule's validFrom. To fix the current row's own values, use update.",
  base_levy_other_activity:
    'A rule only reads the rules of its own activity. Check the name passed in baseLevy, baseAddBackLevies or baseCredits against list for this activity.',
  base_levy_self: 'A rule cannot read its own settlements or amount. Name another rule of the activity.',
  levy_form_needs_param:
    'Each amount form has its parameter: rate needs rate, brackets needs brackets, elective_base needs elective, fixed needs fixedAmount or fixedInputName. Pass it along with amountForm.',
  levy_form_param_unexpected:
    "A parameter of another amount form was passed. Pass only the parameter of the chosen amountForm; when changing the form on update, the old form's parameter is dropped on its own.",
  modifier_single_duration:
    'A modifier lasts for durationMonths, or durationPeriods, or until endsOn: pass one of the three, or none for an open-ended one.',
  levy_has_no_settlement_category:
    'This rule says nothing about where its payments are filed, so a settlement cannot be written. Give it a settlement category first, then record the payment.',
  levy_due_not_found:
    'This rule has no such due date. Copy it from an entry of get_activity_statement (schedule): periodStart is its period.from, what is settlement when the entry reads "settlement of <year>", instalment is k when it reads "k of n". A date inside a period is not its first day, and a period before the rule came into force or before the activity started has nothing to settle.',
  levy_files_no_return:
    "This entry reads nothing_due: it comes to zero and files nothing of its own, because its rule computes on none of the activity's figures (an amount from a notice, a stated figure) or its period rides in another return. There is no return to confirm, and nothing to do.",
  levy_period_running:
    'This period has not ended, so its figures are not in yet: a return is filed once the period has closed. Confirm it then.',
  levy_amount_unknown:
    "This entry's amount rests on stated figures never given (missingInputs in get_activity_statement): it reads 0 but is unknown. Ask the user for them and state them with set_activity_inputs; an amount that really is zero then stops being owed, or can be confirmed.",
  levy_due_not_nil:
    'This period is estimated above zero: the recorded movements put receipts (or a VAT balance) in it, so a zero return would contradict them. Ask the user whether the return really was filed at zero, or whether a movement is misdated or filed under the wrong activity, before anything else. If it was paid, that is confirm_levy_payment.',
  nil_return_not_found:
    'No return was confirmed at zero for this due date. Check the levy, periodStart, what and instalment against get_activity_statement, where such an entry reads nil_return.',
  levy_misconfigured:
    'This rule carries parameters the engine cannot read (a bracket table, a due window, a credit list). Fix the rule before asking for the statement.',
  levy_cycle:
    'Two rules read each other in a circle (one assessed on the amount of the other, and back). Break the loop: one of them must be assessed on a measure.',
  invoice_settled:
    'This invoice is already paid in full: nothing is left to receive. Another payment from this client is another invoice, or an income without one.',
  invoice_has_payments:
    'Incomes are already linked to this invoice, so it cannot be cancelled nor change client or currency. Unlink them first with fix_movement (invoice: "none"), or delete them if they never happened.',
  invoice_below_payments:
    'The corrected receivable would fall below what has already been received on this invoice. Check the amounts, or correct the linked incomes first.',
  invoice_already_cancelled: 'This invoice is already cancelled.',
  invoice_not_open: 'This invoice is paid or cancelled: there is nothing left to remind the client of.',
  invoice_reference_taken:
    'Another invoice of this activity already carries that reference, and two invoices of one activity never share one. Check list_invoices; the same reference in another activity is fine.',
  due_before_issue: 'dueOn cannot be earlier than issuedOn.',
  withholding_exceeds_total: 'The withholding cannot exceed what the invoice asks for (base + VAT).',
}
