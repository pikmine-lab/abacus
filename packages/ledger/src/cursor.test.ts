import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { Refusal } from '@abacus/platform'
import { cursorAt, type Position, positionIn } from './cursor.ts'
import type { MovementSort } from './vocabulary.ts'

const refused = (error: unknown) => error instanceof Refusal && error.code === 'bad_cursor'

const BY_NAME: MovementSort = { field: 'counterparty', direction: 'asc' }
const BY_AMOUNT: MovementSort = { field: 'amount', direction: 'desc' }
const BY_DATE: MovementSort = { field: 'date', direction: 'desc' }

const at = (key: string | null, more: Partial<Position> = {}): Position => ({
  key,
  day: '2026-03-08' as CalendarDate,
  recordedAt: '1767225600123456',
  id: '00000000-0000-4000-8000-00000000000a',
  ...more,
})

test('a position is read back as it was, whatever its name holds, and none is not an empty one', () => {
  for (const key of ['Shop', '', null, 'Café « 100 % ». 東京 🥐', 'a.b\n"c"\\'])
    assert.deepEqual(positionIn(cursorAt(BY_NAME, at(key)), BY_NAME), at(key))
  assert.deepEqual(positionIn(cursorAt(BY_AMOUNT, at('9999999999.99')), BY_AMOUNT), at('9999999999.99'))
  assert.deepEqual(positionIn(cursorAt(BY_DATE, at(null)), BY_DATE), at(null))
})

test('a name of 200 characters, the longest one, leaves a cursor of 1,000 characters at most', () => {
  for (const character of ['x', 'é', '東', '\n', '"'])
    assert.ok(cursorAt(BY_NAME, at(character.repeat(200))).length <= 1000)
})

test('bad_cursor: a cursor of another order, or of the same one the other way round', () => {
  const cursor = cursorAt(BY_NAME, at('Shop'))
  for (const sort of [
    BY_AMOUNT,
    BY_DATE,
    { ...BY_NAME, direction: 'desc' },
    { ...BY_NAME, field: 'account' },
  ])
    assert.throws(() => positionIn(cursor, sort as MovementSort), refused)
})

test('bad_cursor: anything altered, cut or added on the way', () => {
  const cursor = cursorAt(BY_NAME, at('Shop'))
  for (let i = 0; i < cursor.length; i++) {
    const other = cursor[i] === 'A' ? 'B' : 'A'
    assert.throws(() => positionIn(cursor.slice(0, i) + other + cursor.slice(i + 1), BY_NAME), refused)
    assert.throws(() => positionIn(cursor.slice(0, i), BY_NAME), refused)
  }
  for (const wrong of [`${cursor}A`, ` ${cursor}`, `${cursor}=`, 'x', '\0', '%', '東京', 'null', '{}'])
    assert.throws(() => positionIn(wrong, BY_NAME), refused, wrong)
})

test('bad_cursor: a whole cursor that holds what the database would choke on', () => {
  for (const [sort, position] of [
    [BY_NAME, at('a\0b')],
    [BY_AMOUNT, at('twelve')],
    [BY_AMOUNT, at('NaN')],
    [BY_AMOUNT, at('1e400')],
    [BY_AMOUNT, at(null)],
    [BY_DATE, at('Shop')],
    [BY_NAME, at('Shop', { day: '2026-02-31' as CalendarDate })],
    [BY_NAME, at('Shop', { day: '0000-01-01' as CalendarDate })],
    [BY_NAME, at('Shop', { recordedAt: '99999999999999999999' })],
    [BY_NAME, at('Shop', { recordedAt: '-1' })],
    [BY_NAME, at('Shop', { id: 'x' })],
  ] as const)
    assert.throws(() => positionIn(cursorAt(sort, position), sort), refused, JSON.stringify(position))
})
