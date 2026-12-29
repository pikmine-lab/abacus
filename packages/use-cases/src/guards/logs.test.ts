import assert from 'node:assert/strict'
import { test } from 'node:test'
import { logProblems } from './logs.ts'

const entered = ['7351.89', 'Quillembourg']
const clean = { web: '✓ Ready in 120ms\n', mcp: '{"event":"entry_failed","userId":"u-1"}\n' }

test('logs holding only identifiers pass', () => {
  assert.deepEqual(logProblems(clean, entered), [])
})

test('a label found in a log is refused with personal_data_in_logs, naming the server and its line', () => {
  const problems = logProblems({ ...clean, web: `${clean.web}⨯ Error: QUILLEMBOURG is taken\n` }, entered)
  assert.equal(problems.length, 1)
  assert.match(problems[0] ?? '', /^personal_data_in_logs web, line 2, says "Quillembourg": /)
})

test('an amount is found however the log writes it', () => {
  for (const written of [
    '7351.89',
    '7351.8900',
    '7351,89',
    '7 351,89 €',
    '7\u202f351,89',
    '$7,351.89',
    '735189',
  ])
    assert.equal(logProblems({ ...clean, mcp: `amount=${written}\n` }, entered).length, 1, written)
})

test('digits that only contain those of the amount are not the amount', () => {
  for (const other of ['17351.89', '7351.8', '27351890', 'port 7351'])
    assert.deepEqual(logProblems({ ...clean, mcp: `${other}\n` }, entered), [], other)
})

test('a search that looked at nothing is refused: no value entered, or nothing kept of a server', () => {
  assert.match(logProblems(clean, []).join(), /^personal_data_in_logs .*no case/)
  assert.match(logProblems({ ...clean, mcp: '' }, entered).join(), /^personal_data_in_logs mcp: .*nothing/)
  assert.match(logProblems({}, entered).join(), /^personal_data_in_logs .*no server/)
})
