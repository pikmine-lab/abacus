// What is already recorded, and what the entries now accept: a value they
// refuse can no longer be saved again, so correcting the row that holds it
// would be refused, whatever is being corrected.
//
// Each column is read against the fields of the entries that write it, by the
// schemas of the entries themselves (packages/application/src/gestures). The
// test goes through every gesture: a field that is neither here nor in
// NOT_STORED fails it.
//
// A commitment is corrected without its name, its period or its schedule being
// refused for what they were before they had bounds. A plan with more payments
// than the bound is still read, and dropped or stated anew: nothing sends it back
// as it is. What is refused only for that, with the code `lifted` names, is
// therefore told apart. Any other refusal counts, the correction's own included.

const field = (table, column, ...fields) => ({ table, column, fields })
/** Postgres gives a decimal as a text, and these fields take a number. */
const numeric = (table, column, ...fields) => ({ table, column, fields, read: Number })

const onAccount = (name) => [`account.create.${name}`, `account.edit.${name}`]
const onActor = (name) => [`actor.create.${name}`, `actor.edit.${name}`]
const onCard = (name) => [`card.create.${name}`, `card.edit.${name}`]
const onCategory = (name) => [`category.create.${name}`, `category.edit.${name}`]
const onCheck = (name) => [`balance-check.record.${name}`, `balance-check.correct.${name}`]
const onMovement = (name) => [`movement.declare.${name}`, `movement.correct.${name}`]
/** What every commitment is declared with, or only the two that pay someone. */
const onCommitment = (name) => [...onPayment(name), `investment-plan.create.${name}`]
const onPayment = (name) => [`subscription.create.${name}`, `financing.create.${name}`]

export const BOUNDS = [
  field('ledger.account', 'name', ...onAccount('name')),
  field('ledger.account', 'institution', ...onAccount('institution')),
  field('ledger.account', 'behavior', ...onAccount('behavior')),
  field('ledger.account', 'opening_balance', ...onAccount('openingBalance')),
  field('ledger.account', 'opened_on', ...onAccount('openedOn')),
  field('ledger.account', 'closed_on', 'account.close.closedOn'),

  field('ledger.actor', 'name', ...onActor('name')),
  field('ledger.actor', 'note', ...onActor('note')),
  numeric('ledger.actor', 'invoice_vat_rate', ...onActor('invoiceVatRate')),
  numeric('ledger.actor', 'invoice_withholding_rate', ...onActor('invoiceWithholdingRate')),
  field('ledger.actor_alias', 'alias', 'actor.add-alias.alias'),

  field('ledger.category', 'name', ...onCategory('name')),
  field('ledger.category', 'group_label', ...onCategory('groupLabel')),

  field('ledger.card', 'name', ...onCard('name')),
  field('ledger.card', 'expiry_month', ...onCard('expiryMonth')),
  field('ledger.card', 'debit_mode', ...onCard('debitMode')),
  numeric('ledger.card', 'statement_day', ...onCard('statementDay')),
  field('ledger.card', 'statement_shift', ...onCard('statementShift')),
  numeric('ledger.card', 'debit_day', ...onCard('debitDay')),
  field('ledger.card', 'debit_shift', ...onCard('debitShift')),
  field('ledger.card_statement', 'debited_on', 'card-statement.validate.debitedOn'),

  field('ledger.balance_check', 'checked_on', ...onCheck('checkedOn')),
  field('ledger.balance_check', 'declared_balance', ...onCheck('declaredBalance')),
  field('ledger.balance_check', 'note', ...onCheck('note')),

  field(
    'ledger.movement',
    'happened_on',
    ...onMovement('happenedOn'),
    'occurrence.confirm.happenedOn',
    'share.refund.on',
  ),
  field('ledger.movement', 'purchased_on', ...onMovement('happenedOn')),
  field('ledger.movement', 'accrual_month', ...onMovement('accrualMonth')),
  field(
    'ledger.movement',
    'amount',
    ...onMovement('amount'),
    ...onMovement('eurAmount'),
    'occurrence.confirm.amount',
    'occurrence.confirm.eurAmount',
    'share.refund.amount',
  ),
  field('ledger.movement', 'original_amount', ...onMovement('amount')),
  field('ledger.movement', 'currency', ...onMovement('currency')),
  field('ledger.movement', 'original_currency', ...onMovement('currency')),
  field('ledger.movement', 'vat_amount', ...onMovement('vatAmount')),
  field('ledger.movement', 'note', ...onMovement('note'), 'check-gap.settle.note'),

  // A correction states the shares of an expense whole: one value per expense.
  {
    ...field('recoveries.advance_share', 'amount', ...onMovement('refundShares')),
    query: `
      select movement_id::text as id,
             json_agg(json_build_object('debtor', json_build_object('id', debtor_actor_id),
                                        'amount', amount::text)) as value
      from recoveries.advance_share where movement_id is not null group by movement_id`,
  },

  { ...field('commitments.commitment', 'label', ...onCommitment('label')), lifted: 'bad_label' },
  field('commitments.commitment', 'label', 'commitment.edit.label'),
  field('commitments.commitment', 'direction', 'subscription.create.direction'),
  field(
    'commitments.commitment',
    'amount',
    'subscription.create.amount',
    'investment-plan.create.amount',
    'commitment.change-price.amount',
  ),
  field('commitments.commitment', 'currency', ...onPayment('currency'), 'commitment.change-price.currency'),
  field('commitments.commitment', 'period_unit', ...onCommitment('periodUnit'), 'commitment.edit.periodUnit'),
  {
    ...numeric('commitments.commitment', 'period_count', ...onCommitment('periodCount')),
    lifted: 'bad_period',
  },
  numeric('commitments.commitment', 'period_count', 'commitment.edit.periodCount'),
  field(
    'commitments.commitment',
    'next_due_on',
    ...onCommitment('firstDueOn'),
    'occurrence.confirm.dueOn',
    'occurrence.skip.dueOn',
  ),
  field('commitments.commitment', 'judgment', 'subscription.create.judgment', 'subscription.judge.judgment'),
  field(
    'commitments.commitment',
    'judgment_note',
    'subscription.create.judgmentNote',
    'subscription.judge.note',
  ),
  field(
    'commitments.commitment',
    'engaged_until',
    'subscription.create.engagedUntil',
    'commitment.edit.engagedUntil',
  ),
  {
    ...numeric('commitments.commitment', 'installments_total', 'financing.create.installmentsTotal'),
    lifted: 'schedule_too_long',
  },
  field('commitments.commitment', 'total_amount', 'financing.create.totalAmount'),
  field('commitments.commitment', 'cancelled_on', 'commitment.cancel.effectiveOn'),
  field(
    'commitments.commitment_event',
    'occurred_on',
    'commitment.change-account.effectiveOn',
    'commitment.change-price.effectiveOn',
  ),
  // A schedule is declared whole: one value per financing.
  {
    ...field('commitments.financing_installment', 'amount', 'financing.create.installments'),
    lifted: 'schedule_too_long',
    query: `
      select commitment_id::text as id,
             json_agg(json_build_object('dueOn', due_on::text, 'amount', amount::text)) as value
      from commitments.financing_installment group by commitment_id`,
  },
  // So are the shares of a commitment.
  {
    ...field(
      'recoveries.advance_share',
      'amount',
      ...onPayment('refundShares'),
      'commitment.edit.refundShares',
    ),
    query: `
      select commitment_id::text as id,
             json_agg(json_build_object('debtor', json_build_object('id', debtor_actor_id),
                                        'amount', amount::text, 'perOccurrence', per_occurrence)) as value
      from recoveries.advance_share where commitment_id is not null group by commitment_id`,
  },
  // The plan of a share is stated whole too: its lines, or their number and the first day.
  {
    ...field('recoveries.advance_share_installment', 'amount', 'share.plan.lines'),
    lifted: 'schedule_too_long',
    query: `
      select share_id::text as id,
             json_agg(json_build_object('dueOn', due_on::text, 'amount', amount::text)) as value
      from recoveries.advance_share_installment group by share_id`,
  },
  {
    ...numeric('recoveries.advance_share_installment', 'position', 'share.plan.count'),
    lifted: 'schedule_too_long',
    query: `
      select share_id::text as id, count(*)::text as value
      from recoveries.advance_share_installment group by share_id`,
  },
  {
    ...field('recoveries.advance_share_installment', 'due_on', 'share.plan.firstDueOn'),
    query: `
      select share_id::text as id, min(due_on)::text as value
      from recoveries.advance_share_installment group by share_id`,
  },
  // The line a person has in front of them is told by its day, and paid what it says.
  field('commitments.financing_installment', 'due_on', 'occurrence.confirm.dueOn'),
  field('commitments.financing_installment', 'amount', 'occurrence.confirm.amount'),
  field('investment_operation', 'quantity', 'occurrence.confirm.quantity'),
  field('investment_operation', 'amount', 'occurrence.confirm.investedAmount'),

  field('asset', 'name', 'asset.declare.name', 'asset.rename.name'),
  field('asset', 'nature', 'asset.declare.nature'),
  {
    ...field('asset_price', 'price', 'asset.set-price.price'),
    query: `select asset_id::text as id, price::text as value from asset_price`,
  },
  {
    ...field('asset_price', 'quoted_on', 'asset.set-price.on'),
    query: `select asset_id::text as id, quoted_on::text as value from asset_price`,
  },
  // Each operation is read as a declaration of its own.
  {
    ...field('investment_operation', 'id', 'operation.record.operations'),
    query: `
      select id::text,
             json_build_array(json_strip_nulls(json_build_object(
               'accountId', account_id, 'asset', case when asset_id is not null then json_build_object('id', asset_id) end,
               'type', type, 'quantity', quantity::text, 'amount', amount::text,
               'operatedOn', operated_on::text, 'note', note))) as value
      from investment_operation`,
  },
  field('investment_operation', 'quantity', 'operation.correct.quantity'),
  field('investment_operation', 'amount', 'operation.correct.amount'),
  field('investment_operation', 'operated_on', 'operation.correct.operatedOn'),
  field('investment_operation', 'note', 'operation.correct.note'),

  // A revision sends the whole schedule back, each line by its id.
  {
    ...field('commitments.financing_installment', 'amount', 'financing.revise-schedule.installments'),
    query: `
      select commitment_id::text as id,
             json_agg(json_build_object('id', id, 'dueOn', due_on::text, 'amount', amount::text)) as value
      from commitments.financing_installment group by commitment_id`,
  },
]

/** The fields that no stored value can be read against, and why. */
export const NOT_STORED = {
  'actor.create.aliases': 'each alias is read alone, and only a creation states them together',
  'movement.declare.sourceActor': 'names an actor, whose name is read where it is kept',
  'movement.declare.targetActor': 'names an actor, whose name is read where it is kept',
  'movement.correct.sourceActor': 'names an actor, whose name is read where it is kept',
  'movement.correct.targetActor': 'names an actor, whose name is read where it is kept',
  'check-gap.settle.actor': 'names an actor, whose name is read where it is kept',
  'movement.declare.refundedBy': 'names only the incomes being linked, not those already linked',
  'movement.correct.refundedBy': 'names only the incomes being linked, not those already linked',
  'subscription.create.actor': 'names an actor, whose name is read where it is kept',
  'financing.create.actor': 'names an actor, whose name is read where it is kept',
  'commitment.edit.actor': 'names an actor, whose name is read where it is kept',
  'investment-plan.create.asset': 'names an asset, whose name is read where it is kept',
  'commitment.edit.asset': 'names an asset, whose name is read where it is kept',
  'asset.declare.instrument': 'names what a source quotes, which no person corrects',
  'operation.correct.unitPrice': 'gives the amount with the quantity, and only the amount is kept',
  'share.plan.periodUnit': 'spaces the payments worked out from a count, which are kept by their days',
  'share.plan.periodCount': 'spaces the payments worked out from a count, which are kept by their days',
}

function schemaOf({ entries }, path) {
  const at = path.lastIndexOf('.')
  return entries.find(({ entryName }) => entryName === path.slice(0, at)).input.shape[path.slice(at + 1)]
}

/** The codes the entries that write this column refuse the value it holds with: none when they all take it. */
function refusalsOf(application, { fields, read = (value) => value }, value) {
  return fields.flatMap((path) => {
    const { error } = schemaOf(application, path).safeParse(read(value))
    return error ? error.issues.map(({ params }) => params?.refusal ?? 'invalid_input') : []
  })
}

/** Whether one of the entries that write this column would refuse the value it holds. */
export const isRefused = (application, bound, value) => refusalsOf(application, bound, value).length > 0

/** Whether they refuse it for nothing but the bound that came after it. */
export const isLifted = (application, bound, value) =>
  refusalsOf(application, bound, value).every((code) => code === bound.lifted)

/**
 * The rows that hold a value the entries refuse, as `<table>.<column> <id>`:
 * those that can no longer be saved again, and those only refused for a bound that came after them.
 */
export async function refusedValues(sql, application) {
  const found = { refused: [], lifted: [] }
  for (const bound of BOUNDS) {
    const { table, column } = bound
    const query =
      bound.query ?? `select id::text, ${column}::text as value from ${table} where ${column} is not null`
    for (const { id, value } of await sql.unsafe(`${query} order by 1`))
      if (isRefused(application, bound, value))
        found[isLifted(application, bound, value) ? 'lifted' : 'refused'].push(`${table}.${column} ${id}`)
  }
  return found
}
