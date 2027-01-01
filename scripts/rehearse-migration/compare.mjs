// What the migration changed on the copy: the figures each code gives before
// and after it, and every row, link by link.
//
// A gap names rows by their identifiers, a month or a day, and which figure of
// theirs moved, never what they hold: the result is pasted in a public pull
// request.
//
// Three differences are let through, told apart. A monthly figure one cent off,
// cost or expected back, is a rounding and not a loss. A commitment recorded
// before its name, its period or its schedule had bounds, or a share before its
// plan had one, stays as it is. What came back on a financing goes to its
// payments in the order they were made: one paid in another order than its
// contract may see it move from a payment to another, in that order and never in
// its whole cost. Everything else is a gap.
//
// The investments are counted otherwise on a few points, on purpose:
// `expected.mjs` works out what the new version should read, which is then
// compared with no tolerance, and names what each point changes.
//
// Shares, refunds, repayment plans and sales already over a rule are named
// beside these, changed or not: they come from before, and stop nothing.

import { isDeepStrictEqual } from 'node:util'
import { expectedOf } from './expected.mjs'
import { servedInTurn } from './in-turn.mjs'
import { lineName, NOTHING_HELD } from './investments.mjs'
import { NOTHING_RETURNED } from './recoveries.mjs'

const OUT_OF_ORDER = 'achat payé dans un autre ordre que son contrat'

/** `named`: each row is listed, for someone to look at, rather than only counted. */
const APART = {
  cent: { label: "écart d'un centime", one: 'engagement' },
  bounds: {
    label: "d'avant les bornes, ce qui les dépasse reste lisible et corrigeable",
    one: 'valeur',
    named: true,
  },
  order: { label: OUT_OF_ORDER, one: 'achat', named: true },
  orderMonths: { label: OUT_OF_ORDER, one: 'mois', named: true },
  aboveExpense: { label: 'parts au-dessus de leur dépense', one: 'dépense', named: true },
  aboveShare: { label: 'remboursements au-dessus de leur part', one: 'part', named: true },
  offPlan: { label: 'plan qui ne fait pas sa part', one: 'part', named: true },
  soldFirst: { label: 'ventes avant leur achat', one: 'vente', named: true },
  belowZero: { label: 'quantités négatives', one: 'ligne', named: true },
  isin: { label: "ISIN sans la forme d'un ISIN, qui ne se rend plus", one: 'actif', named: true },
  toCome: { label: 'achats et ventes à venir, qui comptent le jour venu', one: 'opération', named: true },
  turned: { label: 'achat compté avant la vente enregistrée avec lui', one: 'ligne', named: true },
  together: {
    label: 'achat et vente enregistrés ensemble, dans un ordre possible',
    one: 'ligne',
    named: true,
  },
  halfway: { label: 'coût qui tombe sur une moitié, arrondi au-dessus', one: 'ligne', named: true },
  sharedCost: { label: 'actif sur plusieurs comptes, au coût de chacun', one: 'actif', named: true },
  shared: { label: 'actif sur plusieurs comptes, arrondi compte par compte', one: 'actif', named: true },
  borrowed: {
    label: "vendu avant l'achat qui le couvre, ne se prend plus sur un autre compte",
    ...{ one: 'ligne', named: true },
  },
  transferToCome: { label: 'virements à venir, qui comptent le jour venu', one: 'mouvement', named: true },
  toItself: {
    label: "virements d'un compte vers lui-même, qui n'apportent rien",
    ...{ one: 'mouvement', named: true },
  },
  undebited: { label: 'achats en attente de débit, qui sortent ce jour-là', one: 'mouvement', named: true },
  beyond: { label: 'datées après le dernier jour comparé', one: 'opération', named: true },
}

/** An amount as Postgres writes it with two decimals, in cents. */
const cents = (amount) => BigInt(amount.replace('.', ''))
/** How far a figure moved, in cents. What is not said on one side counts for nothing there. */
const moved = (was, is) => cents(is ?? '0.00') - cents(was ?? '0.00')
const sum = (amounts) => amounts.reduce((total, amount) => total + amount, 0n)
const within = (difference, most) => difference <= most && -difference <= most

const byId = (rows) => new Map(rows.map((row) => [row.id, row]))
const union = (...lists) => [...new Set(lists.flat())]

function compareBalances(old, now, on) {
  const [olds, news] = [byId(old.accounts), byId(now.accounts)]
  for (const id of union([...olds.keys()], [...news.keys()]))
    if (olds.get(id)?.balance !== news.get(id)?.balance) on.gap(`compte ${id}`)
}

function compareCurves(old, now, on) {
  for (const id of union(Object.keys(old.curve), Object.keys(now.curve))) {
    const [was, is] = [old.curve[id], now.curve[id]]
    if (!was || !is || was.length !== is.length) {
      on.gap(`compte ${id}`)
      continue
    }
    const changed = was.findIndex((balance, i) => balance !== is[i])
    if (changed >= 0) on.gap(`compte ${id} à partir du ${old.days[changed]}`)
  }
}

/**
 * The purchases of a person paid out of order that may be told apart, by their
 * id: what came back now goes to their payments in the order they were made,
 * to the cent of each, and each payment says nothing else new. Their whole cost
 * in the analyses is not compared: it moves when a ghost payment, which they
 * leave out, gets what another had.
 */
function reorderedOf(old, now, disordered) {
  const besides = ({ refunded, drawn, ...rest } = NOTHING_RETURNED) => ({
    ...rest,
    claimed: refunded != null,
  })
  const kept = disordered.filter(({ id, payments }) => {
    const most = BigInt(payments.length)
    const total = (figure) => sum(payments.map(({ id }) => moved(figure(old, id), figure(now, id))))
    const figures = [({ returned }, id) => returned[id]?.refunded, ({ returned }, id) => returned[id]?.drawn]
    return (
      figures.every((figure) => within(total(figure), most)) &&
      payments.every(
        ({ id }) =>
          id in old.nets === id in now.nets &&
          isDeepStrictEqual(besides(old.returned[id]), besides(now.returned[id])),
      ) &&
      servedInTurn({ id, payments }, old, now)
    )
  })
  return new Map(kept.map((purchase) => [purchase.id, purchase]))
}

/**
 * Whether the purchases paid out of order make the whole change of a month: its
 * net by what their payments of that month moved, to the cent, and its income by
 * the rounding left in the reserve of one that ended then.
 */
function movedByOrder(was, is, old, now, { reordered }) {
  if (!was || !is || was.expenseGross !== is.expenseGross) return false
  const month = is.month.slice(0, 7)
  const purchases = [...reordered.values()]
  const payments = purchases.flatMap(({ payments }) => payments).filter((paid) => paid[is.reading] === month)
  const net = sum(payments.map(({ id }) => moved(old.nets[id], now.nets[id])))
  const over = now.commitments.filter(
    ({ id, reserve }) => reordered.has(id) && reserve?.releasedOn?.slice(0, 7) === month,
  )
  const left = sum(over.map(({ id }) => BigInt(reordered.get(id).payments.length)))
  return moved(was.expenseNet, is.expenseNet) === net && within(moved(was.income, is.income), left)
}

function compareMonths(old, now, on) {
  const key = ({ month, reading }) => `${month.slice(0, 7)} (${reading})`
  const figures = ({ expenseGross, expenseNet, income }) => [expenseGross, expenseNet, income]
  const [olds, news] = [old, now].map(({ months }) => new Map(months.map((m) => [key(m), m])))
  for (const month of union([...olds.keys()], [...news.keys()])) {
    const [was, is] = [olds.get(month), news.get(month)]
    if (was && is && isDeepStrictEqual(figures(was), figures(is))) continue
    if (movedByOrder(was, is, old, now, on)) on.apart('orderMonths', month)
    else on.gap(month)
  }
}

/**
 * The purchase paid out of order that an income was received for, when what it
 * gets back once the purchase is over moves by the rounding left in the reserve
 * and nothing else of it does.
 */
function givenBackByOrder(id, old, now, { reordered }) {
  const purchase = reordered.get(old.linked[id]?.funds)
  if (!purchase || !isDeepStrictEqual(old.returned[id], now.returned[id])) return
  return within(moved(old.nets[id], now.nets[id]), BigInt(purchase.payments.length)) ? purchase : undefined
}

/** What the analyses count of each movement, and what its row says came back. */
function compareNets(old, now, on) {
  const purchaseOf = new Map(
    [...on.reordered.values()].flatMap((purchase) => purchase.payments.map(({ id }) => [id, purchase])),
  )
  const apart = new Set()
  const ids = union(...[old, now].flatMap(({ nets, returned }) => [Object.keys(nets), Object.keys(returned)]))
  for (const id of ids) {
    if (old.nets[id] === now.nets[id] && isDeepStrictEqual(old.returned[id], now.returned[id])) continue
    const purchase = purchaseOf.get(id) ?? givenBackByOrder(id, old, now, on)
    if (purchase) apart.add(purchase)
    else on.gap(`movement ${id}`)
  }
  for (const { id, payments } of apart)
    on.apart('order', `engagement ${id}, ${count(payments.length, 'mouvement')}`)
}

/** The order rows are shown in, by their names. It says nothing when one is gone or new: that is a gap already. */
function compareOrder(what, was, is, on) {
  const there = new Set(is)
  if (was.length === is.length && was.every((name) => there.has(name)) && !isDeepStrictEqual(was, is))
    on.gap(`l'ordre des ${what}`)
}

/** What is still owed, claim by claim, and the order they are shown in. */
function compareClaims(old, now, on) {
  const [olds, news] = [byId(old.claims), byId(now.claims)]
  const [was, is] = [[...olds.keys()], [...news.keys()]]
  for (const id of union(was, is))
    if (!isDeepStrictEqual(olds.get(id), news.get(id))) on.gap(`advance_share ${id}`)
  compareOrder('créances', was, is, on)
}

const ASSET_FIGURES = {
  ...{ name: 'nom', nature: 'nature', held: 'détenu', instrument: 'titre', price: 'dernier cours' },
  ...{ manualPrice: 'cours à la main', manualPricedOn: 'jour du cours à la main' },
}
const LINE_FIGURES = {
  ...{ name: 'nom', quantity: 'quantité', averageCost: 'coût moyen', costBasis: 'coût' },
  ...{ price: 'cours', pricedAt: 'date du cours', byHand: 'origine du cours' },
  ...{ value: 'valeur', gain: 'gain', mass: 'masse' },
}
const PORTFOLIO_FIGURES = { value: 'valeur', unpriced: 'lignes sans cours', masses: 'masses' }
const ACCOUNT_FIGURES = {
  ...{ cash: 'espèces', value: 'valeur', costBasis: 'coût', contributions: 'apports' },
  ...{ performance: 'performance', unpriced: 'lignes sans cours', masses: 'masses' },
}
const OPERATION_FIGURES = {
  ...{ accountId: 'compte', assetId: 'actif', type: 'type', quantity: 'quantité', amount: 'montant' },
  ...{ currency: 'devise', operatedOn: 'jour', note: 'note', movementId: 'mouvement' },
}

/** Rows by their name. One said twice has a second name, which the other side has not. */
function byName(rows, nameOf) {
  const named = new Map()
  for (const row of rows) {
    const name = nameOf(row)
    named.set(named.has(name) ? `${name}, en double` : name, row)
  }
  return named
}

/** Each row that is gone, new, or says something else, with the names of the figures that moved. */
function compareFigures(old, now, nameOf, figures, on) {
  const [olds, news] = [byName(old, nameOf), byName(now, nameOf)]
  for (const name of union([...olds.keys()], [...news.keys()])) {
    const [was, is] = [olds.get(name), news.get(name)]
    if (!was || !is) {
      on.gap(`${name}, ligne ${was ? 'disparue' : 'ajoutée'}`)
      continue
    }
    const changed = Object.keys(figures).filter((figure) => was[figure] !== is[figure])
    if (changed.length) on.gap(`${name} (${changed.map((figure) => figures[figure]).join(', ')})`)
  }
}

const idsOf = (rows) => rows.map(({ id }) => id)

/** What the new version counts otherwise on purpose: `expected.mjs` already put it in what is compared. */
const tell = (rows = [], on) => {
  for (const [rule, what] of rows) on.apart(rule, what)
}

/** Each asset, held or only followed: one without a price shows nowhere else. */
function compareAssets({ held: old, told }, { held: now }, on) {
  tell(told?.assets, on)
  compareFigures(old.assets, now.assets, ({ id }) => `actif ${id}`, ASSET_FIGURES, on)
  compareOrder('actifs', idsOf(old.assets), idsOf(now.assets), on)
}

function compareLines({ held: old, told, uncovered = [] }, { held: now }, on) {
  tell(told?.lines, on)
  for (const line of uncovered)
    on.gap(`${line}, vendu sans aucun achat qui le couvre, et l'actif est aussi sur un autre compte`)
  compareFigures(old.lines, now.lines, lineName, LINE_FIGURES, on)
  compareOrder('positions', old.lines.map(lineName), now.lines.map(lineName), on)
  compareOrder('positions, tous comptes ensemble', old.portfolio.order, now.portfolio.order, on)
}

/** Each asset over all its accounts, as its own page says it. */
function compareWholes({ held: old, told }, { held: now }, on) {
  tell(told?.wholes, on)
  const nameOf = ({ assetId }) => `actif ${assetId}`
  compareFigures(old.wholes, now.wholes, nameOf, LINE_FIGURES, on)
  compareOrder('actifs détenus', old.wholes.map(nameOf), now.wholes.map(nameOf), on)
}

/** Each account, then all of them at once. */
function compareInvestmentAccounts({ held: old, told }, { held: now }, on) {
  tell(told?.accounts, on)
  compareFigures(old.accounts, now.accounts, ({ id }) => `compte ${id}`, ACCOUNT_FIGURES, on)
  compareOrder('comptes', idsOf(old.accounts), idsOf(now.accounts), on)
  compareFigures([old.portfolio], [now.portfolio], () => 'tous les comptes', PORTFOLIO_FIGURES, on)
}

/**
 * The operations, and the order they are listed in. Several recorded together
 * for one day come in no order that means anything: only the moment each was
 * recorded at has to stay in its place.
 */
const compareOperations =
  (recordedAt) =>
  ({ held: old }, { held: now }, on) => {
    compareFigures(old.operations, now.operations, ({ id }) => `opération ${id}`, OPERATION_FIGURES, on)
    const ids = new Set(now.operations.map(({ id }) => id))
    const same =
      old.operations.length === now.operations.length && old.operations.every(({ id }) => ids.has(id))
    if (!same) return
    const placeOf = ({ id, operatedOn }) => `${operatedOn} ${recordedAt[id]}`
    const moved = old.operations.find((operation, i) => placeOf(operation) !== placeOf(now.operations[i]))
    if (moved) on.gap(`l'ordre des opérations à partir du ${moved.operatedOn}`)
  }

const DAYS = {
  value: 'valeur du portefeuille',
  cash: 'espèces du portefeuille',
  contributions: 'apports du portefeuille',
  start: "début de l'historique",
  end: "fin de l'historique",
  high: 'plus haut',
  low: 'plus bas',
  milestones: 'jalons',
}

/** What is said day by day: the worth of a portfolio, the days picked out of it, and the prices of each asset. */
function compareDays({ held: old, told }, { held: now }, on) {
  tell(told?.days, on)
  const compareSeries = (name, was = {}, is = {}) => {
    const changed = union(Object.keys(was), Object.keys(is)).filter((day) => was[day] !== is[day])
    if (changed.length) on.gap(`${name}, ${count(changed.length, 'jour')} à partir du ${changed.sort()[0]}`)
  }
  for (const [series, name] of Object.entries(DAYS)) compareSeries(name, old.days[series], now.days[series])
  for (const id of union(Object.keys(old.prices), Object.keys(now.prices)))
    compareSeries(`actif ${id}, cours`, old.prices[id], now.prices[id])
}

/**
 * One figure of each commitment, picked by `pick`. `apart` names the rule that
 * lets a difference through, from the figure and from the whole commitment.
 */
const perCommitment =
  (pick, apart = () => undefined) =>
  (old, now, on) => {
    const [olds, news] = [byId(old.commitments), byId(now.commitments)]
    for (const id of union([...olds.keys()], [...news.keys()])) {
      const [was, is] = [olds.get(id), news.get(id)]
      if (was && is && isDeepStrictEqual(pick(was), pick(is))) continue
      const rule = was && is && apart(pick(was), pick(is), was, is, on)
      if (rule) on.apart(rule, `engagement ${id}`)
      else on.gap(`engagement ${id}`)
    }
  }

const aCentOff = (was, is) => {
  const difference = cents(is) - cents(was)
  return difference === 1n || difference === -1n ? 'cent' : undefined
}

/** What covers a purchase paid out of order moves by the rounding of each payment, and nothing else of it does. */
const coveredByOrder = (was, is, { id }, _, { reordered }) => {
  if (!reordered.has(id)) return
  const most = BigInt(reordered.get(id).payments.length)
  const flat = ({ reserve, coverage }) => ({
    fixed: [reserve?.received, reserve?.releasedOn, !reserve, !coverage, !coverage?.refunds],
    loose: [
      ...[reserve?.drawn, reserve?.remaining, coverage?.covered, coverage?.ahead],
      ...[coverage?.refunds?.covered, coverage?.refunds?.ahead],
    ],
  })
  const [old, now] = [flat(was), flat(is)]
  const near = old.loose.every((figure, i) => within(moved(figure, now.loose[i]), most))
  return near && isDeepStrictEqual(old.fixed, now.fixed) ? 'order' : undefined
}

const COMMITMENT_CHECKS = [
  ['Échéances en attente', perCommitment(({ pending }) => pending)],
  ['Coût mensuel', perCommitment(({ monthly }) => monthly, aCentOff)],
  ['Attendu en retour', perCommitment(({ expectedBack }) => expectedBack, aCentOff)],
  ['Avancement des financements', perCommitment(({ progress }) => progress)],
  [
    'Réserves et couvertures',
    perCommitment(({ reserve, coverage }) => ({ reserve, coverage }), coveredByOrder),
  ],
  ['Ce que disent les listes', perCommitment(({ listed }) => listed)],
]

const NOBODY = {
  ...{ accounts: [], curve: {}, months: [], commitments: [] },
  ...{ returned: {}, linked: {}, nets: {}, claims: [], held: NOTHING_HELD },
}

/** One check on the figures of every person. */
function perPerson(title, before, after, comparePerson) {
  const check = { title, gaps: [], apart: {} }
  const now = new Map(after.people.map((person) => [person.userId, person]))
  for (const person of before.people) {
    const same = now.get(person.userId) ?? NOBODY
    comparePerson(person, same, {
      reordered: reorderedOf(person, same, before.recoveries.disordered),
      gap: (what) => check.gaps.push(`${what}, utilisateur ${person.userId}`),
      apart: (rule, what) => {
        check.apart[rule] ??= []
        check.apart[rule].push(`${what}, utilisateur ${person.userId}`)
      },
    })
  }
  return check
}

/** The links that are gone, new, or lead elsewhere, by the id of the row they start from: a movement, unless told. */
const changedLinks = (old, now, elsewhere, from = 'movement') =>
  union(Object.keys(old), Object.keys(now)).flatMap((id) => {
    const [was, is] = [old[id], now[id]]
    if (was === is) return []
    return [`${from} ${id}, lien ${!is ? 'perdu' : was ? `vers ${elsewhere}` : 'ajouté'}`]
  })

/** Which commitment each movement pays, and whether each paid line is settled by a movement that pays its own. */
function comparePayments({ payments: old }, { payments: now }) {
  const gaps = changedLinks(old.commitments, now.commitments, 'un autre engagement')
  for (const id of now.astray)
    gaps.push(`financing_installment ${id}, réglée par un mouvement qui ne paie pas son engagement`)
  return { title: 'Paiements', gaps }
}

/** What each income pays back, or was received for, wherever each version of the schema keeps it. */
const compareIncomeLinks = (title, old, now, elsewhere) => ({
  title,
  gaps: [
    ...changedLinks(old.targets, now.targets, elsewhere),
    ...now.astray.map((id) => `movement ${id}, lié à un autre utilisateur`),
  ],
})

/** What each scheduled placement buys, wherever each version of the schema keeps it. */
const comparePlans = (old, now) => ({
  title: 'Actif des versements',
  gaps: [
    ...changedLinks(old.targets, now.targets, 'un autre actif', 'engagement'),
    ...now.astray.map((id) => `engagement ${id}, lié à un autre utilisateur`),
  ],
})

function compareRows(before, after) {
  const [links, values] = [[], []]
  for (const [table, was] of Object.entries(before.tables)) {
    const is = after.tables[table]
    if (!is) {
      values.push(`${table}, table disparue`)
      continue
    }
    for (const key of union(Object.keys(was.rows), Object.keys(is.rows))) {
      const [old, now] = [was.rows[key], is.rows[key]]
      if (!old || !now) {
        values.push(`${table} ${key}, ligne ${old ? 'disparue' : 'ajoutée'}`)
        continue
      }
      for (const [i, column] of was.links.entries())
        if (old.links[i] !== now.links[i]) links.push(`${table}.${column} ${key}`)
      if (old.rest !== now.rest) values.push(`${table} ${key}`)
    }
  }
  return [
    { title: 'Liens', gaps: links },
    { title: 'Autres valeurs enregistrées', gaps: values },
  ]
}

/**
 * What was read before, with the investments as the new version should count
 * them. Two versions that read them the same way have nothing to work out.
 */
function asExpected(before, after, options) {
  const now = new Map(after.people.map((person) => [person.userId, person]))
  const people = before.people.map((person) =>
    !person.held.byEntries && now.get(person.userId)?.held.byEntries
      ? { ...person, ...expectedOf(person, before.investments, options) }
      : person,
  )
  return { ...before, people }
}

/**
 * Every check of the rehearsal. `amounts` has the lines of an asset on several
 * accounts say how many euros they move: an output to publish goes without.
 */
export function compare(before, after, { amounts = false } = {}) {
  const [old, now] = [before.recoveries, after.recoveries]
  const { soldFirst, belowZero } = after.investments.overRule
  const expected = asExpected(before, after, { amounts })
  const held = (title, comparison, overRule) => {
    const check = perPerson(title, expected, after, comparison)
    return { ...check, apart: { ...overRule, ...check.apart } }
  }
  return [
    perPerson('Soldes du jour', before, after, compareBalances),
    perPerson('Courbe des soldes', before, after, compareCurves),
    perPerson('Totaux mensuels', before, after, compareMonths),
    ...COMMITMENT_CHECKS.map(([title, check]) => perPerson(title, before, after, check)),
    comparePayments(before, after),
    perPerson('Net par mouvement', before, after, compareNets),
    { ...perPerson('Créances', before, after, compareClaims), apart: now.overRule },
    compareIncomeLinks('Remboursements', old.refunds, now.refunds, 'une autre part'),
    compareIncomeLinks('Réserves', old.fundings, now.fundings, 'un autre engagement'),
    comparePlans(before.investments.plans, after.investments.plans),
    held('Actifs', compareAssets),
    held('Positions', compareLines, { belowZero }),
    held('Actifs, tous comptes ensemble', compareWholes),
    held('Comptes de placement', compareInvestmentAccounts),
    held('Opérations', compareOperations(before.investments.recordedAt), { soldFirst }),
    held('Valeur par jour', compareDays),
    ...compareRows(before, after),
  ]
}

export const isClean = (checks) => checks.every(({ gaps }) => gaps.length === 0)

const SHOWN = 20
const count = (n, one) => `${n} ${one}${n > 1 && !one.endsWith('s') ? 's' : ''}`

/** The first of them, a line each, and how many are left. */
const listed = (rows, indent) => [
  ...rows.slice(0, SHOWN).map((row) => `${indent}${row}`),
  ...(rows.length > SHOWN ? [`${indent}et ${count(rows.length - SHOWN, 'autre')}`] : []),
]

/**
 * Each check in a line, then its gaps, then what is told apart. `none` and
 * `some` are how a check that compares nothing says it.
 */
export function report(checks) {
  return checks
    .flatMap(({ title, gaps, apart = {}, none = 'identique', some = 'écart' }) => [
      `${title} : ${gaps.length ? count(gaps.length, some) : none}`,
      ...listed(gaps, '  '),
      ...Object.entries(apart).flatMap(([rule, rows]) => {
        const { label, one, named } = APART[rule]
        if (!rows.length) return []
        return [`  à part, ${label} : ${count(rows.length, one)}`, ...(named ? listed(rows, '    ') : [])]
      }),
    ])
    .join('\n')
}
