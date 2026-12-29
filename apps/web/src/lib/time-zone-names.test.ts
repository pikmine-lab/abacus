import assert from 'node:assert/strict'
import { test } from 'node:test'
import { currentName, namesOf, RENAMED } from './time-zone-names.ts'

const known = Intl.supportedValuesOf('timeZone')
const storedAs = (timeZone: string) => new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions().timeZone

// The day Node takes the current name of a place, what is saved changes with
// it, and its line here has nothing left to say.
test('every renamed time zone is one Node saves and lists under its former name', () => {
  for (const [former, current] of Object.entries(RENAMED)) {
    assert.ok(known.includes(former), former)
    assert.equal(storedAs(current), former)
    assert.equal(known.includes(current), false, current)
  }
})

test('a time zone goes by one name, whichever the browser or the server gives', () => {
  assert.equal(currentName('Europe/Kiev'), 'Europe/Kyiv')
  assert.equal(currentName('Europe/Kyiv'), 'Europe/Kyiv')
  assert.equal(currentName('Europe/Paris'), 'Europe/Paris')
  assert.equal(currentName('Mars/Olympus'), 'Mars/Olympus')
  const names = known.map(currentName)
  assert.equal(new Set(names).size, known.length)
})

test('a time zone is found by its current name and by the former one', () => {
  assert.deepEqual(namesOf('Asia/Kolkata'), ['Asia/Kolkata', 'Asia/Calcutta'])
  assert.deepEqual(namesOf('Asia/Calcutta'), ['Asia/Kolkata', 'Asia/Calcutta'])
  assert.deepEqual(namesOf('Europe/Paris'), ['Europe/Paris'])
})
