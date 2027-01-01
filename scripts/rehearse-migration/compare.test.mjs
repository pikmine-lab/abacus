import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compare, isClean, report } from './compare.mjs'

const [CURRENT, SHARES] = ['a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000002']
const [MOVEMENT, PAYMENT] = ['b0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002']
const LINE = 'f0000000-0000-4000-8000-000000000001'
const [FIRST, SECOND] = ['b0000000-0000-4000-8000-000000000003', 'b0000000-0000-4000-8000-000000000004']
const [REFUND, FUNDING] = ['b0000000-0000-4000-8000-000000000005', 'b0000000-0000-4000-8000-000000000006']
const [SHARE, ON_TOTAL] = ['50000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000002']
const [RENT, SOFA] = ['c0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000002']
const [FUND, HOUSE] = ['e0000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000002']
const [BUY, SALE, FEE] = [1, 2, 3].map((n) => `10000000-0000-4000-8000-00000000000${n}`)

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

/** A dinner half paid back, and the two payments of the sofa, which drew on its reserve. */
const returned = () => ({
  [MOVEMENT]: {
    refunded: '20.00',
    drawn: null,
    lastRefundedOn: '2026-03-02',
    claimState: 'open',
    refundsMovementId: null,
    refundsCommitmentId: null,
    shares: [
      {
        id: SHARE,
        debtorActorId: 'nora',
        amount: '45.00',
        refunded: '20.00',
        state: 'open',
        lastRefundedOn: '2026-03-02',
      },
    ],
  },
  [FIRST]: bare({ drawn: '33.33' }),
  [SECOND]: bare({ drawn: '16.67' }),
  [REFUND]: bare({ refundsMovementId: MOVEMENT }),
})

const bare = (figures) => ({
  refunded: null,
  drawn: null,
  lastRefundedOn: null,
  claimState: null,
  refundsMovementId: null,
  refundsCommitmentId: null,
  shares: [],
  ...figures,
})

const claims = () => [
  {
    id: SHARE,
    debtorActorId: 'nora',
    amount: '45.00',
    refunded: '20.00',
    remaining: '25.00',
    lastRefundedOn: '2026-03-02',
    accountId: CURRENT,
    movementId: MOVEMENT,
    commitmentId: null,
    plan: [
      { dueOn: '2026-03-02', amount: '22.50' },
      { dueOn: '2026-04-02', amount: '22.50' },
    ],
    nextDue: { dueOn: '2026-03-02', amount: '2.50' },
    late: '2.50',
  },
  {
    id: ON_TOTAL,
    debtorActorId: 'jules',
    amount: '30.00',
    refunded: '0.00',
    remaining: '30.00',
    lastRefundedOn: null,
    accountId: SHARES,
    movementId: null,
    commitmentId: SOFA,
    plan: [],
    nextDue: null,
    late: '0.00',
  },
]

const recoveries = () => ({
  refunds: { targets: { [REFUND]: SHARE }, astray: [] },
  fundings: { targets: { [FUNDING]: SOFA }, astray: [] },
  disordered: [],
  overRule: { aboveExpense: [], aboveShare: [], offPlan: [] },
})

/** A fund and an unlisted asset on one account: bought, partly sold, and a fee recorded with the sale. */
const held = () => ({
  accounts: [
    {
      id: SHARES,
      cash: '-30.00',
      value: '30.00',
      costBasis: '250.00',
      contributions: '20.00',
      performance: null,
      unpriced: 1,
      masses: 'fund 60.00 50.00 10.00 0, real_estate 0.00 200.00  1',
    },
  ],
  portfolio: {
    value: '60.00',
    unpriced: 1,
    masses: 'fund 60.00 50.00 10.00 0, real_estate 0.00 200.00  1',
    order: [`compte ${SHARES}, actif ${FUND}`, `compte ${SHARES}, actif ${HOUSE}`],
  },
  assets: [
    {
      id: FUND,
      name: 'Fonds de Nora',
      nature: 'fund',
      held: true,
      instrument: '["euronext","FR0000000001-XPAR","Fonds de Nora","FR0000000001"]',
      price: '12.00000000',
      manualPrice: null,
      manualPricedOn: null,
    },
    {
      id: HOUSE,
      name: 'Maison de Jules',
      nature: 'real_estate',
      held: true,
      instrument: null,
      price: null,
      manualPrice: null,
      manualPricedOn: null,
    },
  ],
  lines: [
    {
      accountId: SHARES,
      assetId: FUND,
      name: 'Fonds de Nora',
      quantity: '5.00000000',
      averageCost: '10.00000000',
      costBasis: '50.00',
      price: '12.00000000',
      pricedAt: '2026-03-02T16:30:00.000Z',
      byHand: false,
      value: '60.00',
      gain: '10.00',
      mass: 'fund',
    },
    {
      accountId: SHARES,
      assetId: HOUSE,
      name: 'Maison de Jules',
      quantity: '1.00000000',
      averageCost: '200.00000000',
      costBasis: '200.00',
      price: null,
      pricedAt: null,
      byHand: false,
      value: null,
      gain: null,
      mass: 'real_estate',
    },
  ],
  wholes: [
    {
      assetId: FUND,
      name: 'Fonds de Nora',
      quantity: '5.00000000',
      averageCost: '10.00000000',
      costBasis: '50.00',
      price: '12.00000000',
      pricedAt: '2026-03-02T16:30:00.000Z',
      byHand: false,
      value: '60.00',
      gain: '10.00',
      mass: 'fund',
    },
    {
      assetId: HOUSE,
      name: 'Maison de Jules',
      quantity: '1.00000000',
      averageCost: '200.00000000',
      costBasis: '200.00',
      price: null,
      pricedAt: null,
      byHand: false,
      value: null,
      gain: null,
      mass: 'real_estate',
    },
  ],
  operations: [
    { ...operation(FEE, 'fee', '2026-03-02'), assetId: null, quantity: null, note: 'Frais de Nora' },
    operation(SALE, 'sell', '2026-03-02'),
    operation(BUY, 'buy', '2026-03-01'),
  ],
  days: {
    value: { '2026-03-01': '20.00', '2026-03-02': '30.00' },
    cash: { '2026-03-01': '-40.00', '2026-03-02': '-30.00' },
    contributions: { '2026-03-01': '20.00', '2026-03-02': '20.00' },
    start: { '2026-03-01': 'day 20.00 20.00 0.00' },
    end: { '2026-03-02': 'day 30.00 20.00 10.00' },
    high: { '2026-03-02': 'day 30.00 20.00 10.00' },
    low: { '2026-03-01': 'day 20.00 20.00 0.00' },
    milestones: { '2026-03-01': 'day 20.00 20.00 0.00', '2026-03-02': 'day 30.00 20.00 10.00' },
  },
  prices: { [FUND]: { '2026-03-01': '11.00000000', '2026-03-02': '12.00000000' }, [HOUSE]: {} },
})

const operation = (id, type, operatedOn) => ({
  id,
  accountId: SHARES,
  assetId: FUND,
  type,
  quantity: '5.00000000',
  amount: '60.00',
  currency: 'EUR',
  operatedOn,
  note: null,
  movementId: null,
})

/** The sale and the fee were recorded together: which comes first means nothing. */
const investments = () => ({
  recordedAt: {
    [BUY]: '2026-03-01 10:00:00+00',
    [SALE]: '2026-03-02 10:00:00+00',
    [FEE]: '2026-03-02 10:00:00+00',
  },
  pricedAt: { [FUND]: '2026-03-02T16:30:00.000Z', [HOUSE]: null },
  movements: [],
  plans: { targets: { [RENT]: FUND }, astray: [] },
  overRule: { soldFirst: [], belowZero: [] },
})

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
        returned: returned(),
        linked: {},
        nets: { [MOVEMENT]: '70.00', [FIRST]: '0.00', [SECOND]: '16.66' },
        claims: claims(),
        held: held(),
      },
    ],
    tables: {
      movement: { links: ['category_id'], rows: { [MOVEMENT]: { links: ['c1'], rest: 'digest' } } },
    },
    payments: { commitments: { [PAYMENT]: SOFA }, astray: [] },
    recoveries: recoveries(),
    investments: investments(),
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

test('what came back on a movement and moves is a gap, named by the movement alone', () => {
  const changes = [
    [MOVEMENT, (p) => (p.nets[MOVEMENT] = '70.01')],
    [FIRST, (p) => delete p.nets[FIRST]],
    [FUNDING, (p) => (p.nets[FUNDING] = '0.01')],
    [MOVEMENT, (p) => (p.returned[MOVEMENT].refunded = '20.01')],
    [FIRST, (p) => (p.returned[FIRST].drawn = '33.32')],
    [MOVEMENT, (p) => (p.returned[MOVEMENT].lastRefundedOn = '2026-03-03')],
    [MOVEMENT, (p) => (p.returned[MOVEMENT].claimState = 'settled')],
    [MOVEMENT, (p) => (p.returned[MOVEMENT].shares[0].debtorActorId = 'jules')],
    [MOVEMENT, (p) => (p.returned[MOVEMENT].shares[0].amount = '45.01')],
    [MOVEMENT, (p) => (p.returned[MOVEMENT].shares[0].refunded = '20.01')],
    [MOVEMENT, (p) => (p.returned[MOVEMENT].shares[0].state = 'written_off')],
    [MOVEMENT, (p) => (p.returned[MOVEMENT].shares = [])],
    [REFUND, (p) => (p.returned[REFUND].refundsMovementId = FIRST)],
    [REFUND, (p) => delete p.returned[REFUND]],
    [FUNDING, (p) => (p.returned[FUNDING] = bare({ refundsCommitmentId: SOFA }))],
  ]
  for (const [id, change] of changes) {
    const changed = after()
    change(changed.people[0])
    const checks = compare(before(), changed)
    assert.deepEqual(gapsOf(checks), { 'Net par mouvement': [`movement ${id}, utilisateur user-1`] })
    assert.doesNotMatch(report(checks), /\d[.,]\d{2}|nora|jules/)
  }
})

test('a claim that changes, goes, appears or takes another place is a gap, named by its share alone', () => {
  const changes = [
    (claim) => (claim.debtorActorId = 'jules'),
    (claim) => (claim.amount = '45.01'),
    (claim) => (claim.refunded = '20.01'),
    (claim) => (claim.remaining = '24.99'),
    (claim) => (claim.lastRefundedOn = null),
    (claim) => (claim.accountId = SHARES),
    (claim) => (claim.movementId = FIRST),
    (claim) => (claim.commitmentId = SOFA),
    (claim) => claim.plan.pop(),
    (claim) => (claim.plan[1].amount = '22.51'),
    (claim) => (claim.nextDue.dueOn = '2026-04-02'),
    (claim) => (claim.nextDue = null),
    (claim) => (claim.late = '0.00'),
  ]
  const gap = { Créances: [`advance_share ${SHARE}, utilisateur user-1`] }
  for (const change of changes) {
    const changed = after()
    change(changed.people[0].claims[0])
    const checks = compare(before(), changed)
    assert.deepEqual(gapsOf(checks), gap)
    assert.doesNotMatch(report(checks), /\d[.,]\d{2}|nora|jules/)
  }
  const without = after()
  without.people[0].claims.shift()
  assert.deepEqual(gapsOf(compare(before(), without)), gap)
  assert.deepEqual(gapsOf(compare(without, after())), gap)

  const reversed = after()
  reversed.people[0].claims.reverse()
  assert.deepEqual(gapsOf(compare(before(), reversed)), {
    Créances: ["l'ordre des créances, utilisateur user-1"],
  })
})

test('what a placement buys lost, moved, added or of another user names its commitment', () => {
  const changed = after()
  const { plans } = changed.investments
  plans.targets = { [RENT]: HOUSE, [SOFA]: FUND }
  plans.astray = [SOFA]
  assert.deepEqual(gapsOf(compare(before(), changed)), {
    'Actif des versements': [
      `engagement ${RENT}, lien vers un autre actif`,
      `engagement ${SOFA}, lien ajouté`,
      `engagement ${SOFA}, lié à un autre utilisateur`,
    ],
  })
  plans.targets = {}
  plans.astray = []
  assert.deepEqual(gapsOf(compare(before(), changed)), {
    'Actif des versements': [`engagement ${RENT}, lien perdu`],
  })
})

test('a refund or a funding lost, added, moved to another or to another user names its movement', () => {
  for (const [title, links, elsewhere] of [
    ['Remboursements', 'refunds', 'une autre part'],
    ['Réserves', 'fundings', 'un autre engagement'],
  ]) {
    const [linked] = Object.keys(recoveries()[links].targets)
    const changes = [
      [({ targets }) => delete targets[linked], `movement ${linked}, lien perdu`],
      [({ targets }) => (targets[linked] = 'other'), `movement ${linked}, lien vers ${elsewhere}`],
      [({ targets }) => (targets[PAYMENT] = SHARE), `movement ${PAYMENT}, lien ajouté`],
      [({ astray }) => astray.push(linked), `movement ${linked}, lié à un autre utilisateur`],
    ]
    for (const [change, gap] of changes) {
      const changed = after()
      change(changed.recoveries[links])
      assert.deepEqual(gapsOf(compare(before(), changed)), { [title]: [gap] })
    }
  }
})

const HOLDING = {
  name: ['nom', 'Fonds de Jules'],
  quantity: ['quantité', '5.00000001'],
  averageCost: ['coût moyen', '10.00000001'],
  costBasis: ['coût', '50.01'],
  price: ['cours', '12.00000001'],
  pricedAt: ['date du cours', '2026-03-02T16:30:00.001Z'],
  byHand: ['origine du cours', true],
  value: ['valeur', '60.01'],
  gain: ['gain', null],
  mass: ['masse', 'other'],
}
const FIGURES = {
  Actifs: [
    ['assets', `actif ${FUND}`],
    {
      name: ['nom', 'Fonds de Jules'],
      nature: ['nature', 'other'],
      held: ['détenu', false],
      instrument: ['titre', null],
      price: ['dernier cours', null],
      manualPrice: ['cours à la main', '12.00000000'],
      manualPricedOn: ['jour du cours à la main', '2026-03-02'],
    },
  ],
  Positions: [['lines', `compte ${SHARES}, actif ${FUND}`], HOLDING],
  'Actifs, tous comptes ensemble': [['wholes', `actif ${FUND}`], HOLDING],
  'Comptes de placement': [
    ['accounts', `compte ${SHARES}`],
    {
      cash: ['espèces', '-30.01'],
      value: ['valeur', '30.01'],
      costBasis: ['coût', '250.01'],
      contributions: ['apports', '20.01'],
      performance: ['performance', '10.00'],
      unpriced: ['lignes sans cours', 0],
      masses: ['masses', 'fund 60.01 50.00 10.01 0, real_estate 0.00 200.00  1'],
    },
  ],
  Opérations: [
    ['operations', `opération ${FEE}`],
    {
      accountId: ['compte', CURRENT],
      assetId: ['actif', FUND],
      type: ['type', 'dividend'],
      quantity: ['quantité', '5.00000000'],
      amount: ['montant', '60.01'],
      currency: ['devise', 'USD'],
      note: ['note', 'Frais de Jules'],
      movementId: ['mouvement', MOVEMENT],
    },
  ],
}
const SAYS_SOMETHING = /\d[.,]\d{2}|nora|jules|frais|equity|fund|real_estate|USD/i

test('a figure of a line, of an account or of an operation that moves is a gap, named without saying it', () => {
  for (const [title, [[rows, name], figures]] of Object.entries(FIGURES)) {
    const [row] = held()[rows]
    const told = ['id', 'operatedOn', ...(figures === HOLDING ? ['accountId', 'assetId'] : [])]
    assert.deepEqual(
      Object.keys(figures).sort(),
      Object.keys(row)
        .filter((figure) => !told.includes(figure))
        .sort(),
      `${title}: every figure is changed once`,
    )
    for (const [figure, [label, value]] of Object.entries(figures)) {
      const changed = after()
      changed.people[0].held[rows][0][figure] = value
      const checks = compare(before(), changed)
      assert.deepEqual(gapsOf(checks), { [title]: [`${name} (${label}), utilisateur user-1`] })
      assert.equal(isClean(checks), false)
      assert.doesNotMatch(report(checks), SAYS_SOMETHING)
    }
    const both = after()
    const [[first, [one, is]], [second, [two, too]]] = Object.entries(figures)
    Object.assign(both.people[0].held[rows][0], { [first]: is, [second]: too })
    assert.deepEqual(gapsOf(compare(before(), both)), {
      [title]: [`${name} (${one}, ${two}), utilisateur user-1`],
    })
  }
})

test('an asset, a line, an account or an operation that is gone, or that appears, is a gap', () => {
  for (const [title, [[rows, name]]] of Object.entries(FIGURES)) {
    const without = after()
    without.people[0].held[rows].shift()
    assert.deepEqual(gapsOf(compare(before(), without)), {
      [title]: [`${name}, ligne disparue, utilisateur user-1`],
    })
    assert.deepEqual(gapsOf(compare(without, after())), {
      [title]: [`${name}, ligne ajoutée, utilisateur user-1`],
    })
    // A page that starts where the one before ended says a row twice.
    const twice = after()
    twice.people[0].held[rows].push(held()[rows][0])
    assert.deepEqual(gapsOf(compare(before(), twice)), {
      [title]: [`${name}, en double, ligne ajoutée, utilisateur user-1`],
    })
  }
})

test('an asset without a price that is gone, or that appears, is a gap', () => {
  const without = after()
  const { held: read } = without.people[0]
  read.assets = read.assets.filter(({ id }) => id !== HOUSE)
  delete read.prices[HOUSE]
  const gap = (what) => ({ Actifs: [`actif ${HOUSE}, ligne ${what}, utilisateur user-1`] })
  assert.deepEqual(gapsOf(compare(before(), without)), gap('disparue'))
  assert.deepEqual(gapsOf(compare(without, after())), gap('ajoutée'))
})

test('a figure of the whole portfolio that moves is a gap, named without saying it', () => {
  const figures = {
    value: ['valeur', '60.01'],
    unpriced: ['lignes sans cours', 0],
    masses: ['masses', ''],
  }
  assert.deepEqual([...Object.keys(figures), 'order'], Object.keys(held().portfolio))
  for (const [figure, [label, value]] of Object.entries(figures)) {
    const changed = after()
    changed.people[0].held.portfolio[figure] = value
    const checks = compare(before(), changed)
    assert.deepEqual(gapsOf(checks), {
      'Comptes de placement': [`tous les comptes (${label}), utilisateur user-1`],
    })
    assert.doesNotMatch(report(checks), SAYS_SOMETHING)
  }
})

test('assets, accounts and lines shown in another order are a gap, unless one is gone or new', () => {
  for (const [title, what, listOf] of [
    ['Actifs', 'actifs', ({ assets }) => assets],
    ['Positions', 'positions', ({ lines }) => lines],
    ['Positions', 'positions, tous comptes ensemble', ({ portfolio }) => portfolio.order],
    ['Actifs, tous comptes ensemble', 'actifs détenus', ({ wholes }) => wholes],
    ['Comptes de placement', 'comptes', ({ accounts }) => accounts],
  ]) {
    const both = [before(), after()]
    // A second account, which the others have no need of.
    for (const { people } of both) people[0].held.accounts.push({ ...held().accounts[0], id: CURRENT })
    const list = listOf(both[1].people[0].held)
    list.reverse()
    assert.deepEqual(gapsOf(compare(...both)), { [title]: [`l'ordre des ${what}, utilisateur user-1`] })
    list.pop()
    const gaps = gapsOf(compare(...both))[title] ?? []
    assert.ok(!gaps.some((gap) => gap.startsWith("l'ordre")), what)
  }
})

test('the same asset on two accounts makes two lines, each compared with its own', () => {
  const both = [before(), after()]
  for (const { people } of both) {
    const [line] = people[0].held.lines
    people[0].held.lines.push({ ...line, accountId: CURRENT, costBasis: '70.00' })
  }
  assert.deepEqual(gapsOf(compare(...both)), {})
  both[1].people[0].held.lines.at(-1).costBasis = '50.00'
  assert.deepEqual(gapsOf(compare(...both)), {
    Positions: [`compte ${CURRENT}, actif ${FUND} (coût), utilisateur user-1`],
  })
})

test('operations listed in another order are a gap from the first one that moves, those recorded together are not', () => {
  const ordered = (...ids) => {
    const changed = after()
    const { operations } = changed.people[0].held
    changed.people[0].held.operations = ids.map((id) => operations.find((operation) => operation.id === id))
    return gapsOf(compare(before(), changed))
  }
  assert.deepEqual(ordered(SALE, FEE, BUY), {})
  const gap = (day) => ({ Opérations: [`l'ordre des opérations à partir du ${day}, utilisateur user-1`] })
  assert.deepEqual(ordered(BUY, FEE, SALE), gap('2026-03-02'))
  assert.deepEqual(ordered(FEE, BUY, SALE), gap('2026-03-02'))

  // Recorded at two moments of one day, an operation has its place.
  const apart = [before(), after()]
  for (const { investments } of apart) investments.recordedAt[FEE] = '2026-03-02 10:00:00.000001+00'
  apart[1].people[0].held.operations = [SALE, FEE, BUY].map((id) =>
    held().operations.find((operation) => operation.id === id),
  )
  assert.deepEqual(gapsOf(compare(...apart)), gap('2026-03-02'))
})

test('an operation that changes day says so, and takes another place', () => {
  const changed = after()
  const { operations } = changed.people[0].held
  operations[2].operatedOn = '2026-03-03'
  operations.unshift(operations.pop())
  assert.deepEqual(gapsOf(compare(before(), changed)), {
    Opérations: [
      `opération ${BUY} (jour), utilisateur user-1`,
      "l'ordre des opérations à partir du 2026-03-02, utilisateur user-1",
    ],
  })
})

test('a day that moves is a gap, with how many of them and the first', () => {
  const names = {
    value: 'valeur du portefeuille',
    cash: 'espèces du portefeuille',
    contributions: 'apports du portefeuille',
    start: "début de l'historique",
    end: "fin de l'historique",
    high: 'plus haut',
    low: 'plus bas',
    milestones: 'jalons',
  }
  assert.deepEqual(Object.keys(names), Object.keys(held().days))
  for (const [series, name] of Object.entries(names)) {
    const changed = after()
    const days = changed.people[0].held.days[series]
    const last = Object.keys(days).at(-1)
    days[last] = days[last].replace(/\d$/, '1')
    const checks = compare(before(), changed)
    assert.deepEqual(gapsOf(checks), {
      'Valeur par jour': [`${name}, 1 jour à partir du ${last}, utilisateur user-1`],
    })
    assert.doesNotMatch(report(checks), SAYS_SOMETHING)
  }

  // The best day is another one: both are said to have moved.
  const moved = after()
  moved.people[0].held.days.high = { '2026-03-01': 'day 30.00 20.00 10.00' }
  assert.deepEqual(gapsOf(compare(before(), moved)), {
    'Valeur par jour': ['plus haut, 2 jours à partir du 2026-03-01, utilisateur user-1'],
  })

  // A history that starts a day earlier, or that the new version no longer gives.
  const earlier = after()
  earlier.people[0].held.days.value = { '2026-02-28': '0.00', ...held().days.value }
  assert.deepEqual(gapsOf(compare(before(), earlier)), {
    'Valeur par jour': ['valeur du portefeuille, 1 jour à partir du 2026-02-28, utilisateur user-1'],
  })
  const without = after()
  without.people[0].held.days = {}
  assert.equal(gapsOf(compare(before(), without))['Valeur par jour'].length, Object.keys(names).length)
  assert.deepEqual(gapsOf(compare(without, without)), {})
})

test('a price that changes, goes or appears is a gap, named by its asset and its day', () => {
  const gap = {
    'Valeur par jour': [`actif ${FUND}, cours, 1 jour à partir du 2026-03-02, utilisateur user-1`],
  }
  const changed = after()
  changed.people[0].held.prices[FUND]['2026-03-02'] = '12.00000001'
  const checks = compare(before(), changed)
  assert.deepEqual(gapsOf(checks), gap)
  assert.doesNotMatch(report(checks), SAYS_SOMETHING)
  delete changed.people[0].held.prices[FUND]['2026-03-02']
  assert.deepEqual(gapsOf(compare(before(), changed)), gap)
  assert.deepEqual(gapsOf(compare(changed, after())), gap)

  const without = after()
  delete without.people[0].held.prices[FUND]
  assert.deepEqual(gapsOf(compare(before(), without)), {
    'Valeur par jour': [`actif ${FUND}, cours, 2 jours à partir du 2026-03-01, utilisateur user-1`],
  })
})

test('a sale before its purchase and a quantity below zero, there from before, are named and stop nothing', () => {
  const both = [before(), after()]
  for (const { investments } of both)
    investments.overRule = {
      soldFirst: [`opération ${SALE}`],
      belowZero: [`compte ${SHARES}, actif ${FUND}`, `compte ${CURRENT}, actif ${FUND}`],
    }
  const checks = compare(...both)
  assert.equal(isClean(checks), true)
  const text = report(checks)
  assert.match(
    text,
    new RegExp(
      `^Positions : identique\n${[
        ' {2}à part, quantités négatives : 2 lignes',
        ` {4}compte ${SHARES}, actif ${FUND}`,
        ` {4}compte ${CURRENT}, actif ${FUND}`,
      ].join('\n')}$`,
      'm',
    ),
  )
  assert.match(
    text,
    new RegExp(
      `^Opérations : identique\n {2}à part, ventes avant leur achat : 1 vente\n {4}opération ${SALE}$`,
      'm',
    ),
  )
})

/**
 * The sofa, its second line paid first: the money received goes to the payments
 * in the order they were made, so a part of it moves from one month to the next.
 */
function paidOutOfOrder() {
  const [old, now] = [before(), after()]
  for (const side of [old, now])
    side.recoveries.disordered = [
      {
        id: SOFA,
        payments: [
          { id: SECOND, cash: '2026-02', accrual: '2026-03' },
          { id: FIRST, cash: '2026-03', accrual: '2026-03' },
        ],
      },
    ]
  const month = (reading, name, net) => ({
    reading,
    month: `${name}-01`,
    expenseGross: '90.00',
    expenseNet: net,
    income: '5.00',
  })
  old.people[0].months = [
    month('cash', '2026-02', '40.00'),
    month('cash', '2026-03', '60.00'),
    month('accrual', '2026-03', '100.00'),
    month('accrual', '2026-04', '7.00'),
  ]
  now.people[0].months = [
    month('cash', '2026-02', '23.34'),
    month('cash', '2026-03', '76.66'),
    month('accrual', '2026-03', '100.00'),
    month('accrual', '2026-04', '7.00'),
  ]
  const person = now.people[0]
  Object.assign(person.nets, { [FIRST]: '16.66', [SECOND]: '0.00' })
  person.returned[FIRST].drawn = '16.67'
  person.returned[SECOND].drawn = '33.33'
  const paid = { amount: '33.33', kind: 'expense', ghost: false, share: null, funds: null }
  for (const { people } of [old, now]) {
    people[0].commitments[1].purchase = { total: '66.66', claims: [], lines: [FIRST, SECOND] }
    people[0].linked = { [FIRST]: paid, [SECOND]: paid, [FUNDING]: income(50, { funds: SOFA }) }
  }
  return { old, now, person }
}

test('a purchase paid out of order is told apart with its months, as long as its whole cost stays', () => {
  const { old, now } = paidOutOfOrder()
  const checks = compare(old, now)
  assert.deepEqual(gapsOf(checks), {})
  assert.equal(isClean(checks), true)
  const text = report(checks)
  assert.match(
    text,
    /^Totaux mensuels : identique\n {2}à part, achat payé dans un autre ordre que son contrat : 2 mois\n {4}2026-02 \(cash\), utilisateur user-1\n {4}2026-03 \(cash\), utilisateur user-1$/m,
  )
  assert.match(
    text,
    new RegExp(
      `^Net par mouvement : identique\n {2}à part, achat payé dans un autre ordre que son contrat : 1 achat\n {4}engagement ${SOFA}, 2 mouvements, utilisateur user-1$`,
      'm',
    ),
  )
  assert.doesNotMatch(text, /\d[.,]\d{2}(?!\d)/)
})

test('a purchase paid out of order that nothing changes is not told apart', () => {
  const { old } = paidOutOfOrder()
  assert.doesNotMatch(report(compare(old, old)), /à part/)
})

const THIRD = 'b0000000-0000-4000-8000-000000000007'
const euros = (amount) => amount.toFixed(2)

/**
 * A purchase of 180 in three payments of 60, whose contract says first, second,
 * third, and which was paid second, first, third. `was` and `is` are what each
 * version gives to the three of them, in the order of the contract. `drawn`
 * is what the list says of it, the ghosts included, when that is not the same.
 * `ghosts` are the payments no analysis counts.
 */
function threePayments({ claims = [], incomes, was, is, drawn = { was, is }, ghosts = [] }) {
  const sides = [before(), after()]
  const payments = [SECOND, FIRST, THIRD].map((id, i) => ({
    id,
    cash: `2026-0${i + 1}`,
    accrual: `2026-0${i + 1}`,
  }))
  for (const [side, given, listed] of [
    [sides[0], was, drawn.was],
    [sides[1], is, drawn.is],
  ]) {
    side.recoveries.disordered = [{ id: SOFA, payments }]
    const [person] = side.people
    const sofa = person.commitments[1]
    Object.assign(sofa, { reserve: null, coverage: null })
    sofa.purchase = { total: '180.00', claims, lines: [FIRST, SECOND, THIRD] }
    person.linked = incomes
    for (const [i, id] of [FIRST, SECOND, THIRD].entries()) {
      person.linked = {
        ...person.linked,
        [id]: { amount: '60.00', kind: 'expense', ghost: ghosts.includes(id), share: null, funds: null },
      }
      if (!ghosts.includes(id)) person.nets[id] = euros(60 - given[i])
      else delete person.nets[id]
      delete person.returned[id]
      if (listed?.[i]) person.returned[id] = bare({ drawn: euros(listed[i]) })
    }
    person.months = payments.map(({ id, cash }) => ({
      reading: 'cash',
      month: `${cash}-01`,
      expenseGross: person.nets[id] ? '60.00' : '0.00',
      expenseNet: person.nets[id] ?? '0.00',
      income: '0.00',
    }))
  }
  return sides
}

const income = (amount, link) => ({
  amount: euros(amount),
  kind: 'income',
  ghost: false,
  share: null,
  funds: null,
  ...link,
})
const NOT_LISTED = { was: null, is: null }
const owedInAll = (amount) => [{ id: ON_TOTAL, amount: euros(amount) }]

test('money given to the payments in another order than they were made stops the delivery', () => {
  const ways = {
    'a reserve': { incomes: { [FUNDING]: income(70, { funds: SOFA }) } },
    'a share of the total': {
      claims: owedInAll(180),
      incomes: { [REFUND]: income(70, { share: ON_TOTAL }) },
      drawn: NOT_LISTED,
    },
  }
  for (const [way, given] of Object.entries(ways)) {
    const right = compare(...threePayments({ ...given, was: [60, 10, 0], is: [10, 60, 0] }))
    assert.deepEqual(gapsOf(right), {}, way)
    assert.match(report(right), /^Net par mouvement : identique\n {2}à part, achat payé dans un autre ordre/m)

    // The last line of the contract gives all it had to the first payment, which had nothing.
    assert.deepEqual(gapsOf(compare(...threePayments({ ...given, was: [10, 0, 60], is: [10, 60, 0] }))), {})

    // The last payment first, all of them alike, or the money before the payment it had to reach.
    for (const is of [
      [10, 0, 60],
      [20, 30, 20],
      [0, 60, 10],
    ]) {
      const wrong = compare(...threePayments({ ...given, was: [60, 10, 0], is }))
      assert.deepEqual(Object.keys(gapsOf(wrong)), ['Totaux mensuels', 'Net par mouvement'], way)
      assert.doesNotMatch(report(wrong), /à part|\d[.,]\d{2}(?!\d)/)
    }
  }
})

test('a share of a part of the total covers that part of each payment, and a reserve what is left of it', () => {
  // Half of each payment is owed, 45 came back of it, and 40 were received: 30 and 30, then 15 and 10.
  const both = {
    claims: owedInAll(90),
    incomes: { [REFUND]: income(45, { share: ON_TOTAL }), [FUNDING]: income(40, { funds: SOFA }) },
    was: [60, 25, 0],
  }
  const drawn = { was: [30, 10, 0], is: [10, 30, 0] }
  assert.deepEqual(gapsOf(compare(...threePayments({ ...both, is: [25, 60, 0], drawn }))), {})
  // The refund skips to the last payment: what was drawn, and the whole, stay the same.
  const wrong = compare(...threePayments({ ...both, is: [10, 60, 15], drawn }))
  assert.deepEqual(Object.keys(gapsOf(wrong)), ['Totaux mensuels', 'Net par mouvement'])
})

test('a ghost income reaches the list and not the analyses, each in the order of the payments', () => {
  const given = {
    incomes: {
      [FUNDING]: income(10, { funds: SOFA }),
      [PAYMENT]: income(70, { funds: SOFA, ghost: true }),
    },
    was: [10, 0, 0],
  }
  const listed = [60, 20, 0]
  const right = threePayments({ ...given, is: [0, 10, 0], drawn: { was: listed, is: [20, 60, 0] } })
  assert.deepEqual(gapsOf(compare(...right)), {})
  const wrong = threePayments({ ...given, is: [0, 10, 0], drawn: { was: listed, is: [20, 0, 60] } })
  assert.ok('Net par mouvement' in gapsOf(compare(...wrong)))
})

test('each payment is held to its cent, in what it drew and in what its shares brought, though the sum stays', () => {
  const gaps = [FIRST, SECOND].map((id) => `movement ${id}, utilisateur user-1`)
  const drawn = (off) =>
    threePayments({
      incomes: { [FUNDING]: income(70, { funds: SOFA }) },
      was: [60, 10, 0],
      is: [10, 60, 0],
      drawn: { was: [60, 10, 0], is: [10 + off, 60 - off, 0] },
    })
  // Each payment also has a share of its own, 5 of it back.
  const refunded = (off) => {
    const sides = threePayments({
      claims: owedInAll(90),
      incomes: {
        [REFUND]: income(45, { share: ON_TOTAL }),
        [MOVEMENT]: income(5, { share: 'of-first' }),
        [PAYMENT]: income(5, { share: 'of-second' }),
      },
      was: [35, 20, 0],
      is: [20, 35, 0],
      drawn: NOT_LISTED,
    })
    const own = (id, amount) => bare({ refunded: euros(amount), shares: [{ id }] })
    Object.assign(sides[0].people[0].returned, {
      [FIRST]: own('of-first', 35),
      [SECOND]: own('of-second', 20),
    })
    Object.assign(sides[1].people[0].returned, {
      [FIRST]: own('of-first', 20 + off),
      [SECOND]: own('of-second', 35 - off),
    })
    return sides
  }
  for (const sides of [drawn, refunded]) {
    assert.deepEqual(gapsOf(compare(...sides(0.01))), {})
    assert.deepEqual(gapsOf(compare(...sides(0.02)))['Net par mouvement']?.toSorted(), gaps.toSorted())
  }
})

test('what covers a purchase paid out of order moves by a cent a payment, and no further', () => {
  const figures = [
    (c) => [c.reserve, 'drawn'],
    (c) => [c.reserve, 'remaining'],
    (c) => [c.coverage, 'covered'],
    (c) => [c.coverage, 'ahead'],
    (c) => [c.coverage.refunds, 'covered'],
    (c) => [c.coverage.refunds, 'ahead'],
  ]
  for (const pick of figures)
    for (const [amount, gaps] of [
      ['9.98', {}],
      ['9.97', { 'Réserves et couvertures': [`engagement ${SOFA}, utilisateur user-1`] }],
    ]) {
      const { old, now } = paidOutOfOrder()
      for (const { people } of [old, now]) {
        const sofa = people[0].commitments[1]
        sofa.reserve = { received: '50.00', drawn: '10.00', remaining: '10.00', releasedOn: null }
        sofa.coverage = { covered: '10.00', ahead: '10.00', refunds: { covered: '10.00', ahead: '10.00' } }
      }
      const [part, figure] = pick(now.people[0].commitments[1])
      part[figure] = amount
      assert.deepEqual(gapsOf(compare(old, now)), gaps)
    }
})

test('a ghost payment takes its turn: what it gets leaves the analyses, and is no loss', () => {
  for (const given of [
    { incomes: { [FUNDING]: income(70, { funds: SOFA }) } },
    {
      claims: owedInAll(180),
      incomes: { [REFUND]: income(70, { share: ON_TOTAL }) },
      drawn: NOT_LISTED,
    },
  ]) {
    const paid = { ...given, ghosts: [SECOND], was: [60, 10, 0] }
    assert.deepEqual(gapsOf(compare(...threePayments({ ...paid, is: [10, 60, 0] }))), {})
    // What the other payments get is still theirs to the cent.
    for (const is of [
      [0, 60, 0],
      [0, 60, 10],
      [10, 0, 60],
    ])
      assert.ok('Net par mouvement' in gapsOf(compare(...threePayments({ ...paid, is }))))
  }
})

test('a payment that enters the analyses, or leaves them, is a gap', () => {
  const given = { incomes: { [FUNDING]: income(70, { funds: SOFA }) }, was: [60, 10, 0], is: [10, 60, 0] }
  for (const side of [0, 1]) {
    const sides = threePayments(given)
    delete sides[side].people[0].nets[THIRD]
    assert.ok('Net par mouvement' in gapsOf(compare(...sides)))
  }
  // Missing from both, and no ghost: nothing says what it costs.
  const sides = threePayments(given)
  for (const { people } of sides) delete people[0].nets[THIRD]
  assert.ok('Net par mouvement' in gapsOf(compare(...sides)))
})

test('money that the new version no longer sees is a gap, though it shares out the rest in order', () => {
  for (const [id, given] of [
    [FUNDING, { incomes: { [FUNDING]: income(70, { funds: SOFA }) } }],
    [
      REFUND,
      {
        claims: owedInAll(180),
        incomes: { [REFUND]: income(70, { share: ON_TOTAL }) },
        drawn: NOT_LISTED,
      },
    ],
  ]) {
    const [old, now] = threePayments({ ...given, was: [60, 10, 0], is: [0, 40, 0] })
    now.people[0].linked[id] = { ...now.people[0].linked[id], amount: '40.00' }
    assert.ok('Net par mouvement' in gapsOf(compare(old, now)))
  }
  const [old, now] = threePayments({
    claims: owedInAll(180),
    incomes: { [REFUND]: income(180, { share: ON_TOTAL }) },
    drawn: NOT_LISTED,
    was: [60, 60, 60],
    is: [30, 30, 30],
  })
  now.people[0].commitments[1].purchase.claims = owedInAll(90)
  assert.ok('Net par mouvement' in gapsOf(compare(old, now)))
})

test('a purchase paid out of order may cost a cent more or less by payment, and no more', () => {
  const twoCents = paidOutOfOrder()
  Object.assign(twoCents.person.nets, { [FIRST]: '16.67', [SECOND]: '0.01' })
  twoCents.person.returned[FIRST].drawn = '16.66'
  twoCents.person.returned[SECOND].drawn = '33.32'
  twoCents.person.months[0].expenseNet = '23.35'
  twoCents.person.months[1].expenseNet = '76.67'
  twoCents.person.months[2].expenseNet = '100.02'
  twoCents.person.commitments[1].reserve = {
    received: '50.00',
    drawn: '33.31',
    remaining: '16.69',
    releasedOn: null,
  }
  const checks = compare(twoCents.old, twoCents.now)
  assert.deepEqual(gapsOf(checks), {})
  assert.match(
    report(checks),
    new RegExp(`^Réserves et couvertures : identique\n.+ : 1 achat\n {4}engagement ${SOFA}, `, 'm'),
  )

  const threeCents = paidOutOfOrder()
  threeCents.person.nets[SECOND] = '0.03'
  threeCents.person.months[0].expenseNet = '23.37'
  assert.deepEqual(gapsOf(compare(threeCents.old, threeCents.now)), {
    'Totaux mensuels': ['2026-02 (cash), utilisateur user-1', '2026-03 (cash), utilisateur user-1'],
    'Net par mouvement': [`movement ${FIRST}, utilisateur user-1`, `movement ${SECOND}, utilisateur user-1`],
  })
})

test('beside a purchase paid out of order, any other change is a gap', () => {
  const month = ['2026-02 (cash), utilisateur user-1']
  const changes = [
    ['Totaux mensuels', (p) => (p.months[0].expenseNet = '23.35'), month],
    ['Totaux mensuels', (p) => (p.months[0].expenseGross = '90.01'), month],
    ['Totaux mensuels', (p) => (p.months[0].income = '5.01'), month],
    ['Totaux mensuels', (p) => (p.months[3].expenseNet = '7.01'), ['2026-04 (accrual), utilisateur user-1']],
    [
      'Net par mouvement',
      (p) => (p.returned[MOVEMENT].refunded = '20.01'),
      [`movement ${MOVEMENT}, utilisateur user-1`],
    ],
    [
      'Réserves et couvertures',
      (p) => (p.commitments[1].reserve.received = '50.01'),
      [`engagement ${SOFA}, utilisateur user-1`],
    ],
    [
      'Réserves et couvertures',
      (p) => (p.commitments[1].coverage.refunds = { covered: '0.00', ahead: '0.00' }),
      [`engagement ${SOFA}, utilisateur user-1`],
    ],
  ]
  for (const [title, change, gaps] of changes) {
    const { old, now, person } = paidOutOfOrder()
    change(person)
    assert.deepEqual(gapsOf(compare(old, now)), { [title]: gaps })
  }
  // What a payment says besides its figures has no reason to move.
  const { old, now, person } = paidOutOfOrder()
  person.returned[FIRST].lastRefundedOn = '2026-03-09'
  assert.deepEqual(Object.keys(gapsOf(compare(old, now))), ['Totaux mensuels', 'Net par mouvement'])
})

test('the cent left in the reserve of a purchase paid out of order moves the income of the day it is over', () => {
  const settled = () => {
    const { old, now, person } = paidOutOfOrder()
    const reserve = { received: '50.00', drawn: '50.00', remaining: '0.00', releasedOn: '2026-04-05' }
    old.people[0].commitments[1].reserve = reserve
    person.commitments[1].reserve = { ...reserve, drawn: '49.99', remaining: '0.01' }
    person.months[3].income = '5.01'
    // The income that fed it gets that cent back.
    person.nets[FUNDING] = '0.01'
    return { old, now, person }
  }
  const { old, now } = settled()
  assert.deepEqual(gapsOf(compare(old, now)), {})
  const further = settled()
  further.person.months[3].income = '5.03'
  further.person.nets[FUNDING] = '0.03'
  assert.deepEqual(gapsOf(compare(further.old, further.now)), {
    'Totaux mensuels': ['2026-04 (accrual), utilisateur user-1'],
    'Net par mouvement': [`movement ${FUNDING}, utilisateur user-1`],
  })
})

test('what was already over a rule is told apart by its row, and stops nothing', () => {
  const both = [before(), after()]
  for (const { recoveries } of both)
    recoveries.overRule = {
      aboveExpense: [`movement ${MOVEMENT}`],
      aboveShare: [`advance_share ${SHARE}`],
      offPlan: [`advance_share ${SHARE}`, `advance_share ${ON_TOTAL}`],
    }
  const checks = compare(...both)
  assert.equal(isClean(checks), true)
  assert.match(
    report(checks),
    new RegExp(
      `^Créances : identique\n${[
        ' {2}à part, parts au-dessus de leur dépense : 1 dépense',
        ` {4}movement ${MOVEMENT}`,
        ' {2}à part, remboursements au-dessus de leur part : 1 part',
        ` {4}advance_share ${SHARE}`,
        ' {2}à part, plan qui ne fait pas sa part : 2 parts',
        ` {4}advance_share ${SHARE}`,
        ` {4}advance_share ${ON_TOTAL}`,
      ].join('\n')}$`,
      'm',
    ),
  )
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
    'Net par mouvement',
    'Créances',
    'Actifs',
    'Positions',
    'Actifs, tous comptes ensemble',
    'Comptes de placement',
    'Opérations',
    'Valeur par jour',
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
