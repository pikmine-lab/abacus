// What is already recorded, and what the entries now accept: a value they
// refuse can no longer be saved again, so correcting the row that holds it
// would be refused, whatever is being corrected.
//
// Each column is read against the fields of the entries that write it, by the
// schemas of the entries themselves (packages/application/src/gestures). The
// test goes through every gesture: a field that is neither here nor in
// NOT_STORED fails it.

const field = (table, column, ...fields) => ({ table, column, fields })
/** Postgres gives a decimal as a text, and these fields take a number. */
const numeric = (table, column, ...fields) => ({ table, column, fields, read: Number })

const onAccount = (name) => [`account.create.${name}`, `account.edit.${name}`]
const onActor = (name) => [`actor.create.${name}`, `actor.edit.${name}`]
const onCard = (name) => [`card.create.${name}`, `card.edit.${name}`]
const onCategory = (name) => [`category.create.${name}`, `category.edit.${name}`]
const onCheck = (name) => [`balance-check.record.${name}`, `balance-check.correct.${name}`]
const onMovement = (name) => [`movement.declare.${name}`, `movement.correct.${name}`]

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

  field('ledger.movement', 'happened_on', ...onMovement('happenedOn')),
  field('ledger.movement', 'purchased_on', ...onMovement('happenedOn')),
  field('ledger.movement', 'accrual_month', ...onMovement('accrualMonth')),
  field('ledger.movement', 'amount', ...onMovement('amount'), ...onMovement('eurAmount')),
  field('ledger.movement', 'original_amount', ...onMovement('amount')),
  field('ledger.movement', 'currency', ...onMovement('currency')),
  field('ledger.movement', 'original_currency', ...onMovement('currency')),
  field('ledger.movement', 'vat_amount', ...onMovement('vatAmount')),
  field('ledger.movement', 'note', ...onMovement('note'), 'check-gap.settle.note'),

  // A correction states the shares of an expense whole: one value per expense.
  {
    ...field('advance_share', 'amount', ...onMovement('refundShares')),
    query: `
      select movement_id::text as id,
             json_agg(json_build_object('debtor', json_build_object('id', debtor_actor_id),
                                        'amount', amount::text)) as value
      from advance_share where movement_id is not null group by movement_id`,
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
}

function schemaOf({ entries }, path) {
  const at = path.lastIndexOf('.')
  return entries.find(({ entryName }) => entryName === path.slice(0, at)).input.shape[path.slice(at + 1)]
}

/** Whether one of the entries that write this column would refuse the value it holds. */
export function isRefused(application, { fields, read = (value) => value }, value) {
  return fields.some((path) => !schemaOf(application, path).safeParse(read(value)).success)
}

/** The rows that hold a value the entries refuse, as `<table>.<column> <id>`. */
export async function refusedValues(sql, application) {
  const refused = []
  for (const bound of BOUNDS) {
    const { table, column } = bound
    const query =
      bound.query ?? `select id::text, ${column}::text as value from ${table} where ${column} is not null`
    for (const { id, value } of await sql.unsafe(`${query} order by 1`))
      if (isRefused(application, bound, value)) refused.push(`${table}.${column} ${id}`)
  }
  return refused
}
