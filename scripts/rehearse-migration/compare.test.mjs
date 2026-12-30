import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compare, isClean, report } from './compare.mjs'

const [CURRENT, SHARES] = ['a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000002']
const [MOVEMENT, PAYMENT] = ['b0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002']
const LINE = 'f0000000-0000-4000-8000-000000000001'
const [RENT, SOFA] = ['c0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000002']

/** A subscription and a financing under way, as each version reads them. */
function commitments() {
  return [
    {
      id: RENT,
      pending: [`2026-03-01 850.00 ${CURRENT} false`, `2026-04-01 850.00 ${CURRENT} true`],
      monthly: '850.00',
      expectedBack: '40.00',
      progress: null,
      reserve: null,
      coverage: null,
      listed: {
        nextDueOn: '2026-03-01',
        accountId: CURRENT,
        nextAccountMove: { accountId: SHARES, effectiveOn: '2026-05-01' },
        cancelledOn: null,
        settledOn: null,
        cardId: 'd1',
        assetId: null,
        targetAccountId: null,
      },
    },
    {
      id: SOFA,
      pending: [],
      monthly: '33.33',
      expectedBack: '0.00',
      progress: {
        paid: 1,
        paidTotal: '33.33',
        remainingDue: '66.67',
        nextDueOn: '2026-03-05',
        amount: '33.33',
      },
      reserve: { received: '50.00', drawn: '33.33', remaining: '16.67', releasedOn: null },
      coverage: { covered: '33.33', ahead: '16.67', refunds: null },
      listed: {
        nextDueOn: '2026-03-05',
        accountId: CURRENT,
        nextAccountMove: null,
        cancelledOn: null,
        settledOn: null,
        cardId: null,
        assetId: 'e1',
        targetAccountId: SHARES,
      },
    },
  ]
}

/** One person with two accounts and two commitments. */
function before() {
  return {
    people: [
      {
        userId: 'user-1',
        days: ['2026-03-01', '2026-03-02'],
        accounts: [
          { id: CURRENT, balance: '90.00' },
          { id: SHARES, balance: '-30.00' },
        ],
        curve: { [CURRENT]: ['100.00', '90.00'], [SHARES]: ['0.00', '-30.00'] },
        months: [
          {
            reading: 'cash',
            month: '2026-03-01',
            expenseGross: '10.00',
            expenseNet: '10.00',
            income: '0.00',
          },
        ],
        commitments: commitments(),
      },
    ],
    tables: {
      movement: { links: ['category_id'], rows: { [MOVEMENT]: { links: ['c1'], rest: 'digest' } } },
    },
    payments: { commitments: { [PAYMENT]: SOFA }, astray: [] },
  }
}

/** What the new code reads when nothing is lost. */
const after = () => before()

const gapsOf = (checks) =>
  Object.fromEntries(checks.filter(({ gaps }) => gaps.length).map(({ title, gaps }) => [title, gaps]))

test('nothing lost: every check is identical, and nothing is counted apart', () => {
  const checks = compare(before(), after())
  assert.deepEqual(gapsOf(checks), {})
  assert.equal(isClean(checks), true)
  assert.doesNotMatch(report(checks), /à part|attendu,/)
  assert.match(report(checks), /^Soldes du jour : identique$/m)
  assert.match(report(checks), /^Coût mensuel : identique$/m)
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

test('a curve that moves is a gap, from its first day', () => {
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

test('a monthly figure a cent off is counted apart, two cents off is a gap', () => {
  const figures = [
    ['Coût mensuel', 'monthly', ['849.99', '850.01'], ['849.98', '850.02']],
    ['Attendu en retour', 'expectedBack', ['39.99', '40.01'], ['39.98', '40.02']],
  ]
  for (const [title, figure, oneOff, twoOff] of figures) {
    for (const value of oneOff) {
      const changed = after()
      changed.people[0].commitments[0][figure] = value
      const checks = compare(before(), changed)
      assert.deepEqual(gapsOf(checks), {})
      assert.equal(isClean(checks), true)
      assert.match(
        report(checks),
        new RegExp(`^${title} : identique\\n {2}à part, écart d'un centime : 1 engagement$`, 'm'),
      )
    }
    for (const value of twoOff) {
      const changed = after()
      changed.people[0].commitments[0][figure] = value
      const checks = compare(before(), changed)
      assert.deepEqual(gapsOf(checks), { [title]: [`engagement ${RENT}, utilisateur user-1`] })
      assert.equal(isClean(checks), false)
      assert.ok(!report(checks).includes(value))
    }
  }
})

test('anything else that moves on a commitment is a gap, named by the commitment alone', () => {
  const changes = [
    ['Échéances en attente', 0, (c) => c.pending.pop()],
    ['Échéances en attente', 0, (c) => (c.pending[0] = `2026-03-02 850.00 ${CURRENT} false`)],
    ['Échéances en attente', 0, (c) => (c.pending[0] = `2026-03-01 850.01 ${CURRENT} false`)],
    ['Échéances en attente', 0, (c) => (c.pending[0] = `2026-03-01 850.00 ${SHARES} false`)],
    ['Échéances en attente', 0, (c) => (c.pending[0] = `2026-03-01 850.00 ${CURRENT} true`)],
    ['Avancement des financements', 1, (c) => (c.progress.paid = 2)],
    ['Avancement des financements', 1, (c) => (c.progress.paidTotal = '33.34')],
    ['Avancement des financements', 1, (c) => (c.progress.remainingDue = '66.66')],
    ['Avancement des financements', 1, (c) => (c.progress.nextDueOn = '2026-03-06')],
    ['Avancement des financements', 1, (c) => (c.progress.amount = '33.34')],
    ['Avancement des financements', 1, (c) => (c.progress = null)],
    ['Réserves et couvertures', 1, (c) => (c.reserve.remaining = '16.68')],
    ['Réserves et couvertures', 1, (c) => (c.reserve = null)],
    ['Réserves et couvertures', 1, (c) => (c.coverage.covered = '33.34')],
    ['Réserves et couvertures', 1, (c) => (c.coverage.refunds = { covered: '1.00', ahead: '0.00' })],
    ['Ce que disent les listes', 0, (c) => (c.listed.nextDueOn = '2026-03-02')],
    ['Ce que disent les listes', 0, (c) => (c.listed.accountId = SHARES)],
    ['Ce que disent les listes', 0, (c) => (c.listed.nextAccountMove = null)],
    ['Ce que disent les listes', 0, (c) => (c.listed.nextAccountMove.accountId = CURRENT)],
    ['Ce que disent les listes', 0, (c) => (c.listed.nextAccountMove.effectiveOn = '2026-05-02')],
    ['Ce que disent les listes', 0, (c) => (c.listed.cancelledOn = '2026-02-01')],
    ['Ce que disent les listes', 0, (c) => (c.listed.cardId = null)],
    ['Ce que disent les listes', 1, (c) => (c.listed.settledOn = '2026-02-01')],
    ['Ce que disent les listes', 1, (c) => (c.listed.assetId = null)],
    ['Ce que disent les listes', 1, (c) => (c.listed.targetAccountId = CURRENT)],
  ]
  for (const [title, at, change] of changes) {
    const changed = after()
    change(changed.people[0].commitments[at])
    const id = changed.people[0].commitments[at].id
    assert.deepEqual(gapsOf(compare(before(), changed)), {
      [title]: [`engagement ${id}, utilisateur user-1`],
    })
  }
})

/** The sofa, whose second line is due before the one the contract puts first: what falls next changes. */
function outOfOrder() {
  const changed = after()
  const sofa = changed.people[0].commitments[1]
  sofa.oldestDue = { dueOn: '2026-02-20', amount: '40.00' }
  Object.assign(sofa.progress, { nextDueOn: '2026-02-20', amount: '40.00' })
  sofa.listed.nextDueOn = '2026-02-20'
  sofa.monthly = '40.00'
  return { changed, sofa }
}

test('a schedule out of order falls next on its oldest line: told apart, by the commitment', () => {
  const { changed } = outOfOrder()
  const checks = compare(before(), changed)
  assert.deepEqual(gapsOf(checks), {})
  assert.equal(isClean(checks), true)
  for (const title of ['Coût mensuel', 'Avancement des financements', 'Ce que disent les listes'])
    assert.match(
      report(checks),
      new RegExp(
        `^${title} : identique\\n {2}à part, échéancier en désordre, .+ : 1 engagement\\n {4}engagement ${SOFA}, utilisateur user-1$`,
        'm',
      ),
    )
  assert.doesNotMatch(report(checks), /40\.00|2026/)
})

test('beside an out of order schedule, any other change is a gap', () => {
  const changes = [
    ['Avancement des financements', (c) => (c.progress.paid = 2)],
    ['Avancement des financements', (c) => (c.progress.remainingDue = '66.66')],
    ['Ce que disent les listes', (c) => (c.listed.accountId = SHARES)],
    ['Coût mensuel', (c) => (c.monthly = '40.05')],
    ['Réserves et couvertures', (c) => (c.coverage.covered = '33.34')],
  ]
  for (const [title, change] of changes) {
    const { changed, sofa } = outOfOrder()
    change(sofa)
    assert.deepEqual(gapsOf(compare(before(), changed)), {
      [title]: [`engagement ${SOFA}, utilisateur user-1`],
    })
  }
  // What falls next is neither what it was, nor the oldest line.
  const { changed, sofa } = outOfOrder()
  sofa.oldestDue = { dueOn: '2026-02-19', amount: '40.00' }
  assert.deepEqual(Object.keys(gapsOf(compare(before(), changed))), [
    'Coût mensuel',
    'Avancement des financements',
    'Ce que disent les listes',
  ])
})

test('a payment lost, moved to another commitment or added names its movement, a line paid by another its own', () => {
  const changes = [
    [{ commitments: {}, astray: [] }, [`movement ${PAYMENT}, lien perdu`]],
    [
      { commitments: { [PAYMENT]: RENT }, astray: [LINE] },
      [
        `movement ${PAYMENT}, lien vers un autre engagement`,
        `financing_installment ${LINE}, réglée par un mouvement qui ne paie pas son engagement`,
      ],
    ],
    [
      { commitments: { [PAYMENT]: SOFA, [MOVEMENT]: RENT }, astray: [] },
      [`movement ${MOVEMENT}, lien ajouté`],
    ],
  ]
  for (const [payments, gaps] of changes)
    assert.deepEqual(gapsOf(compare(before(), { ...after(), payments })), { Paiements: gaps })
})

test('a commitment that is gone, or that appears, is a gap in every check of commitments', () => {
  const without = after()
  without.people[0].commitments.pop()
  const titles = [
    'Échéances en attente',
    'Coût mensuel',
    'Attendu en retour',
    'Avancement des financements',
    'Réserves et couvertures',
    'Ce que disent les listes',
  ]
  assert.deepEqual(Object.keys(gapsOf(compare(before(), without))), titles)
  assert.deepEqual(Object.keys(gapsOf(compare(without, after()))), titles)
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
    'Échéances en attente',
    'Coût mensuel',
    'Attendu en retour',
    'Avancement des financements',
    'Réserves et couvertures',
    'Ce que disent les listes',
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
  const text = report([{ title: 'Liens', gaps }])
  assert.match(text, /^Liens : 23 écarts$/m)
  assert.match(text, /^ {2}et 3 autres$/m)
  assert.equal(text.split('\n').length, 22)
})

test('what is told apart is named under its check, and stops nothing', () => {
  const rows = Array.from({ length: 21 }, (_, i) => `commitments.commitment.label ${i}`)
  const checks = [{ title: 'Bornes', gaps: [], apart: { bounds: rows }, none: 'aucune', some: 'valeur' }]
  assert.equal(isClean(checks), true)
  assert.match(
    report(checks),
    /^Bornes : aucune\n {2}à part, .+ : 21 valeurs\n {4}commitments\.commitment\.label 0\n(.+\n){19} {4}et 1 autre$/,
  )
  assert.equal(report([{ ...checks[0], apart: { bounds: [] } }]), 'Bornes : aucune')
})
