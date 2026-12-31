import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as application from '../../packages/application/src/index.ts'
import { BOUNDS, isLifted, isRefused, NOT_STORED } from './bounds.mjs'

const { entries } = application

/** What a field holds, whether it may be left out or cleared. */
function inner(schema) {
  return schema.def.innerType ? inner(schema.def.innerType) : schema
}

const isIdOrFlag = (schema) => inner(schema).def.format === 'uuid' || inner(schema).type === 'boolean'

/** Every field a gesture of the ledger takes, as `<entry>.<field>`, but identifiers and flags. */
const taken = entries
  .filter(({ kind, entryName }) => kind === 'gesture' && !entryName.startsWith('preferences.'))
  .flatMap(({ entryName, input }) =>
    Object.entries(input.shape)
      .filter(([, schema]) => !isIdOrFlag(schema))
      .map(([field]) => `${entryName}.${field}`),
  )

const bound = (column) => BOUNDS.find((one) => `${one.table}.${one.column}` === column)

test('every field a gesture bounds is compared with the column that keeps it, or says why not', () => {
  const known = [...BOUNDS.flatMap(({ fields }) => fields), ...Object.keys(NOT_STORED)]
  assert.deepEqual([...new Set(known)].sort(), [...taken].sort())
})

test('a name is refused when it is blank or over 200 characters, wherever one is kept', () => {
  const names = [
    'ledger.account.name',
    'ledger.account.institution',
    'ledger.actor.name',
    'ledger.actor_alias.alias',
    'ledger.card.name',
    'ledger.category.name',
    'ledger.category.group_label',
  ]
  for (const column of names) {
    assert.equal(isRefused(application, bound(column), ' Banque '), false, column)
    assert.equal(isRefused(application, bound(column), 'x'.repeat(200)), false, column)
    for (const value of ['', '   ', 'x'.repeat(201)])
      assert.equal(isRefused(application, bound(column), value), true, column)
  }
})

test('a note is refused over 10,000 characters, that of a balance check over 500', () => {
  for (const [column, most] of [
    ['ledger.movement.note', 10_000],
    ['ledger.actor.note', 10_000],
    ['ledger.balance_check.note', 500],
  ]) {
    assert.equal(isRefused(application, bound(column), 'x'.repeat(most)), false, column)
    assert.equal(isRefused(application, bound(column), 'x'.repeat(most + 1)), true, column)
  }
})

test('an amount, a rate, a day and shares are read as the database gives them', () => {
  const amount = bound('ledger.movement.amount')
  assert.equal(isRefused(application, amount, '9999999999.99'), false)
  assert.equal(isRefused(application, amount, '0.00'), true)
  assert.equal(isRefused(application, bound('ledger.account.opening_balance'), '-12.00'), false)

  const rate = bound('ledger.actor.invoice_vat_rate')
  assert.equal(isRefused(application, rate, '20.00'), false)
  assert.equal(isRefused(application, rate, '100.01'), true)

  const day = bound('ledger.movement.happened_on')
  assert.equal(isRefused(application, day, '2026-02-28'), false)
  assert.equal(isRefused(application, day, '20260-02-28'), true)

  const shares = bound('recoveries.advance_share.amount')
  const share = { debtor: { id: 'a0000000-0000-4000-8000-000000000001' }, amount: '10.00' }
  assert.equal(isRefused(application, shares, [share]), false)
  assert.equal(isRefused(application, shares, [{ ...share, amount: '0.00' }]), true)
  assert.equal(isRefused(application, shares, Array(101).fill(share)), true)
})

test('a commitment is read as the entries that declare one take it', () => {
  const label = bound('commitments.commitment.label')
  assert.equal(isRefused(application, label, 'x'.repeat(200)), false)
  assert.equal(isRefused(application, label, 'x'.repeat(201)), true)
  const period = bound('commitments.commitment.period_count')
  assert.equal(isRefused(application, period, '120'), false)
  assert.equal(isRefused(application, period, '1000'), true)

  const schedule = bound('commitments.financing_installment.amount')
  const line = { dueOn: '2026-02-28', amount: '10.00' }
  assert.equal(isRefused(application, schedule, Array(1600).fill(line)), false)
  assert.equal(isRefused(application, schedule, Array(1601).fill(line)), true)
  assert.equal(isRefused(application, schedule, [{ ...line, dueOn: '20260-02-28' }]), true)

  const shares = BOUNDS.findLast(({ table }) => table === 'recoveries.advance_share')
  const share = {
    debtor: { id: 'a0000000-0000-4000-8000-000000000001' },
    amount: '10.00',
    perOccurrence: true,
  }
  assert.equal(isRefused(application, shares, [share]), false)
  assert.equal(isRefused(application, shares, [{ ...share, amount: '0.00' }]), true)
})

test('the plan of a share is read as the entry that states one takes it', () => {
  const lines = bound('recoveries.advance_share_installment.amount')
  const line = { dueOn: '2026-02-28', amount: '10.00' }
  assert.equal(isRefused(application, lines, Array(1600).fill(line)), false)
  assert.equal(isRefused(application, lines, Array(1601).fill(line)), true)
  assert.equal(isRefused(application, lines, [{ ...line, amount: '0.00' }]), true)
  assert.equal(isRefused(application, lines, [{ ...line, dueOn: '20260-02-28' }]), true)

  const count = bound('recoveries.advance_share_installment.position')
  assert.equal(isRefused(application, count, '1600'), false)
  assert.equal(isRefused(application, count, '1601'), true)
  const first = bound('recoveries.advance_share_installment.due_on')
  assert.equal(isRefused(application, first, '2026-02-28'), false)
  assert.equal(isRefused(application, first, '20260-02-28'), true)

  // Longer than the bound, it is still read, dropped or stated anew: told apart, unless a payment is wrong too.
  assert.equal(isLifted(application, lines, Array(1601).fill(line)), true)
  assert.equal(isLifted(application, count, '1601'), true)
  assert.equal(isLifted(application, lines, [...Array(1601).fill(line), { ...line, amount: '0.00' }]), false)
  assert.equal(isLifted(application, count, '0'), false)
})

test('what a commitment held before the bounds is told apart, as long as a correction takes it back', () => {
  const line = { dueOn: '2026-02-28', amount: '10.00' }
  const writtenBy = (path) => BOUNDS.find(({ fields }) => fields.includes(path))
  const total = writtenBy('financing.create.installmentsTotal')
  const schedule = writtenBy('financing.create.installments')
  for (const [declared, corrected, value] of [
    ['subscription.create.label', 'commitment.edit.label', 'x'.repeat(300)],
    ['subscription.create.periodCount', 'commitment.edit.periodCount', '1000'],
    ['financing.create.installments', 'financing.revise-schedule.installments', Array(1601).fill(line)],
  ]) {
    assert.equal(isLifted(application, writtenBy(declared), value), true, declared)
    assert.equal(isRefused(application, writtenBy(corrected), value), false, corrected)
  }
  assert.equal(isLifted(application, total, '1601'), true)

  // Refused for something else, on its own or beside the bound.
  assert.equal(isLifted(application, total, '0'), false)
  const misdated = { ...line, dueOn: '20260-02-28' }
  assert.equal(isLifted(application, schedule, [misdated]), false)
  assert.equal(isLifted(application, schedule, [...Array(1600).fill(line), misdated]), false)
  assert.equal(isLifted(application, bound('ledger.category.name'), 'x'.repeat(201)), false)
  const correction = writtenBy('commitment.edit.label')
  assert.equal(isRefused(application, correction, 'x'.repeat(100_001)), true)
  assert.equal(isLifted(application, correction, 'x'.repeat(100_001)), false)
})
