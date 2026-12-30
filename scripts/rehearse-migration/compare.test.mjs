import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compare, isClean, report } from './compare.mjs'

const [CURRENT, SHARES] = ['a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000002']
const MOVEMENT = 'b0000000-0000-4000-8000-000000000001'

/** One person with a current account and an investment account that carries a purchase of 30. */
function before() {
  return {
    people: [
      {
        userId: 'user-1',
        today: '2026-03-02',
        days: ['2026-03-01', '2026-03-02'],
        accounts: [
          { id: CURRENT, balance: '90.00', opening: '100.00', openedOn: '2026-03-01' },
          { id: SHARES, balance: '-30.00', opening: '0.00', openedOn: null },
        ],
        curve: { [CURRENT]: ['100.00', '90.00'], [SHARES]: ['0.00', '0.00'] },
        checked: { [SHARES]: ['0.00', '-30.00'] },
        months: [
          {
            reading: 'cash',
            month: '2026-03-01',
            expenseGross: '10.00',
            expenseNet: '10.00',
            income: '0.00',
          },
        ],
      },
    ],
    tables: {
      movement: { links: ['category_id'], rows: { [MOVEMENT]: { links: ['c1'], rest: 'digest' } } },
    },
  }
}

/** What the new code reads when nothing is lost: the curve now counts the purchase. */
function after() {
  const { people, tables } = before()
  for (const person of people) {
    delete person.checked
    person.curve[SHARES] = ['0.00', '-30.00']
  }
  return { people, tables }
}

const checkOf = (checks, title) => checks.find((check) => check.title === title)
const gapsOf = (checks) =>
  Object.fromEntries(checks.filter(({ gaps }) => gaps.length).map(({ title, gaps }) => [title, gaps]))

test('nothing lost: only the curve of the investment account changes, and it is counted apart', () => {
  const checks = compare(before(), after())
  assert.deepEqual(gapsOf(checks), {})
  assert.equal(isClean(checks), true)
  assert.equal(checkOf(checks, 'Courbe des soldes').expected.V1, 1)
  assert.match(report(checks), /^Courbe des soldes : identique\n {2}attendu, V1 \(.+\) : 1 compte$/m)
  assert.match(report(checks), /^Soldes du jour : identique$/m)
})

test('a balance off by a cent is a gap, named by its account alone', () => {
  const changed = after()
  changed.people[0].accounts[0].balance = '90.01'
  const checks = compare(before(), changed)
  assert.deepEqual(gapsOf(checks), { 'Soldes du jour': [`compte ${CURRENT}, utilisateur user-1`] })
  assert.equal(isClean(checks), false)
  assert.match(report(checks), /^Soldes du jour : 1 écart$/m)
  assert.doesNotMatch(report(checks), /90/)
})

test('an opening dated ahead no longer counts: expected when it explains the whole difference', () => {
  const old = before()
  old.people[0].accounts[0].openedOn = '2026-04-01'
  const changed = after()
  changed.people[0].accounts[0].balance = '-10.00'
  const checks = compare(old, changed)
  assert.deepEqual(gapsOf(checks), {})
  assert.equal(checkOf(checks, 'Soldes du jour').expected.V6, 1)

  changed.people[0].accounts[0].balance = '-10.01'
  assert.deepEqual(Object.keys(gapsOf(compare(old, changed))), ['Soldes du jour'])
})

test('an opening that has started counting excuses no difference', () => {
  const changed = after()
  changed.people[0].accounts[0].balance = '-10.00'
  assert.deepEqual(Object.keys(gapsOf(compare(before(), changed))), ['Soldes du jour'])
})

test('a curve that is neither the old one nor what the old code gives to a check is a gap, from its first day', () => {
  const changed = after()
  changed.people[0].curve[SHARES] = ['0.00', '-29.99']
  assert.deepEqual(gapsOf(compare(before(), changed)), {
    'Courbe des soldes': [`compte ${SHARES} à partir du 2026-03-02, utilisateur user-1`],
  })
  changed.people[0].curve[SHARES] = ['0.00', '-30.00']
  changed.people[0].curve[CURRENT] = ['100.01', '90.01']
  assert.deepEqual(gapsOf(compare(before(), changed)), {
    'Courbe des soldes': [`compte ${CURRENT} à partir du 2026-03-01, utilisateur user-1`],
  })
})

test('an account, a curve or a person that is gone, or that appears, is a gap', () => {
  const without = after()
  without.people[0].accounts.pop()
  delete without.people[0].curve[SHARES]
  assert.deepEqual(gapsOf(compare(before(), without)), {
    'Soldes du jour': [`compte ${SHARES}, utilisateur user-1`],
    'Courbe des soldes': [`compte ${SHARES}, utilisateur user-1`],
  })
  assert.deepEqual(Object.keys(gapsOf(compare(without, after()))), ['Soldes du jour', 'Courbe des soldes'])
  assert.deepEqual(Object.keys(gapsOf(compare(before(), { ...after(), people: [] }))), [
    'Soldes du jour',
    'Courbe des soldes',
    'Totaux mensuels',
  ])
})

test('a monthly total that moves names its month and its reading', () => {
  for (const figure of ['expenseGross', 'expenseNet', 'income']) {
    const changed = after()
    changed.people[0].months[0][figure] = '10.01'
    assert.deepEqual(gapsOf(compare(before(), changed)), {
      'Totaux mensuels': ['2026-03 (cash), utilisateur user-1'],
    })
  }
  const without = after()
  without.people[0].months = []
  assert.deepEqual(Object.keys(gapsOf(compare(before(), without))), ['Totaux mensuels'])
})

test('a lost link names its column and its row, and is no other value', () => {
  const changed = after()
  changed.tables.movement.rows[MOVEMENT].links = [null]
  assert.deepEqual(gapsOf(compare(before(), changed)), { Liens: [`movement.category_id ${MOVEMENT}`] })
})

test('a value that changes, a row or a table that is gone, and a row that appears are gaps', () => {
  const changed = after()
  changed.tables.movement.rows[MOVEMENT].rest = 'other'
  assert.deepEqual(gapsOf(compare(before(), changed)), {
    'Autres valeurs enregistrées': [`movement ${MOVEMENT}`],
  })
  const emptied = after()
  emptied.tables.movement.rows = {}
  assert.deepEqual(gapsOf(compare(before(), emptied)), {
    'Autres valeurs enregistrées': [`movement ${MOVEMENT}, ligne disparue`],
  })
  assert.deepEqual(gapsOf(compare(emptied, after())), {
    'Autres valeurs enregistrées': [`movement ${MOVEMENT}, ligne ajoutée`],
  })
  assert.deepEqual(gapsOf(compare(before(), { ...after(), tables: {} })), {
    'Autres valeurs enregistrées': ['movement, table disparue'],
  })
})

test('a long list of gaps is cut, and says how many are left', () => {
  const gaps = Array.from({ length: 23 }, (_, i) => `movement ${i}`)
  const text = report([{ title: 'Liens', gaps, expected: {} }])
  assert.match(text, /^Liens : 23 écarts$/m)
  assert.match(text, /^ {2}et 3 autres$/m)
  assert.equal(text.split('\n').length, 22)
})
