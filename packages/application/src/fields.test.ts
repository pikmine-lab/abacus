import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decimalText, type RefusalCode } from '@abacus/platform'
import * as z from 'zod'
import { refusalOf, refusedWith } from './entry.ts'
import * as fields from './fields.ts'

const { amount, checkNote, day, id, month, name, note, shareAmount, signedAmount } = fields

const accepts = (field: z.ZodType, values: readonly string[]) => {
  for (const value of values) assert.equal(field.parse(value), value)
}
const refuses = (field: z.ZodType, values: readonly unknown[]) => {
  for (const value of values) assert.equal(field.safeParse(value).success, false, JSON.stringify(value))
}

/** Refuses each value, with the code the entry answers. */
const refusesWith = (code: RefusalCode, field: z.ZodType, values: readonly string[]) => {
  for (const value of values) {
    const { error } = field.safeParse(value)
    assert.ok(error, JSON.stringify(value))
    assert.equal(refusalOf(error), code, JSON.stringify(value))
  }
}

test('every field says its longest text, for the check that goes through the entries', () => {
  assert.deepEqual(
    Object.entries(fields).map(([field, schema]) => [
      field,
      z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }).maxLength,
    ]),
    Object.entries({
      amount: 336,
      checkNote: 500,
      day: 10,
      id: 36,
      month: 10,
      name: 200,
      note: 10_000,
      shareAmount: 336,
      signedAmount: 336,
    }),
  )
})

test('an identifier is a uuid', () => {
  accepts(id, ['3f2b8c1e-5d4a-4b6f-9a7c-0123456789ab'])
  refuses(id, ['', 'none', '3f2b8c1e5d4a4b6f9a7c0123456789ab', '{3f2b8c1e-5d4a-4b6f-9a7c-0123456789ab}'])
})

test('a day exists in the calendar', () => {
  accepts(day, ['2026-12-29', '2024-02-29', '0001-01-01', '9999-12-31'])
  refusesWith('bad_day', day, ['2026-02-31', '2025-02-29', '2026-13-01', '2026-1-1', '29/12/2026', ''])
  refusesWith('bad_day', day, ['2026-12-29T10:00', 'the day of the holidays'])
  // Postgres has no year 0: it would refuse the day itself, with an error no one can act on.
  refusesWith('bad_day', day, ['0000-01-01'])
})

test('a month is kept, from itself or from one of its days', () => {
  accepts(month, ['2026-08', '0001-01'])
  assert.equal(month.parse('2026-08-05'), '2026-08')
  // As it has always been read: only the month counts.
  assert.equal(month.parse('2026-02-31'), '2026-02')
  refusesWith('bad_month', month, ['2026-13', '2026-00', '2026-8', '2026', '08/2026', '2026-08-', '0000-01'])
  refusesWith('bad_month', month, ['', 'août', 'the month of the holidays', '2026-08-5', '2026-08-05T10:00'])
})

const NOT_A_NUMBER = ['', 'abc', 'NaN', 'Infinity', '1e3', '1,5', '.5', '5.', '+1', ' 1', '--1', '-', '-.5']
const TOO_LARGE = ['10000000000', '-10000000000']

test('an amount is a plain decimal above zero', () => {
  accepts(amount, ['12.34', '12', '0.01', '9999999999.99'])
  refusesWith('bad_amount', amount, ['0', '0.00', '-1', '-0.01', '-0'])
  refusesWith('bad_amount', amount, [...NOT_A_NUMBER, ...TOO_LARGE])
  refuses(amount, [12.34])
})

test('a signed amount may also be zero or negative', () => {
  accepts(signedAmount, ['12.34', '0', '-0.01', '-9999999999.99'])
  refusesWith('invalid_input', signedAmount, [...NOT_A_NUMBER, ...TOO_LARGE])
})

test('what someone owes on a share is refused by codes of its own', () => {
  accepts(shareAmount, ['12.34'])
  refusesWith('advance_amount_invalid', shareAmount, ['0', '-1'])
  // An interface that was given no amount for a share has nothing else to send.
  refusesWith('advance_needs_amount', shareAmount, NOT_A_NUMBER)
})

test('an amount takes every number a computation leaves, and does not round it', () => {
  // The last two are the longest a number can be: the smallest one, and one with all its digits.
  for (const value of [100 / 3, 0.1 + 0.2, 0.1 + 0.2 - 0.3, 1.0049999999, 5e-324, 2.2250738585072014e-308]) {
    accepts(amount, [decimalText(value)])
    accepts(signedAmount, [decimalText(value), decimalText(-value)])
  }
  accepts(signedAmount, [`-9999999999.${'9'.repeat(324)}`])
  refusesWith('bad_amount', amount, [`0.${'0'.repeat(324)}1`])
})

test('a name loses the spaces around it, and holds 1 to 200 characters', () => {
  assert.equal(name.parse('  Le Petit  Restaurant '), 'Le Petit  Restaurant')
  accepts(name, ['x', 'x'.repeat(200)])
  assert.equal(name.parse(` ${'x'.repeat(200)} `).length, 200)
  refuses(name, ['', '   ', 'x'.repeat(201)])
})

test('a note holds 10 000 characters, and stays as written', () => {
  accepts(note, ['', ' two\nlines ', 'x'.repeat(10_000)])
  refuses(note, ['x'.repeat(10_001)])
})

test('the note of a check holds 500 characters, an emoji counting for one', () => {
  accepts(checkNote, ['', '🧾'.repeat(500)])
  refusesWith('note_too_long', checkNote, ['x'.repeat(501), '🧾'.repeat(501)])
})

test('no text takes the null character, which Postgres cannot store', () => {
  for (const field of [name, note, checkNote]) refuses(field, ['a\0b'])
})

// Checked by the compiler, never run.
void (() => {
  refusedWith('bad_month', 'why')
  // @ts-expect-error only a code of the register makes a refusal
  refusedWith('not_registered', 'why')
})
