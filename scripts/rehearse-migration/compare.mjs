// What the migration changed on the copy: the figures each code gives before
// and after it, and every row, link by link.
//
// A gap names rows by their identifiers, a month or a day, never by what they
// hold: the result is pasted in a public pull request.
//
// Four differences are let through, told apart. A monthly figure one cent off,
// cost or expected back, is a rounding and not a loss. A financing whose lines
// still due do not follow their dates now falls next on the oldest of them. A
// commitment recorded before its name, its period or its schedule had bounds
// stays as it is. What came back on a financing goes to its payments in the
// order they were made: one paid in another order than its contract may see it
// move from a payment to another, in that order and never in its whole cost. Everything else is a gap.
//
// Shares, refunds and repayment plans already over a rule are named beside
// these, changed or not: they come from before, and stop nothing.

import { isDeepStrictEqual } from 'node:util'
import { servedInTurn } from './in-turn.mjs'
import { NOTHING_RETURNED } from './recoveries.mjs'

const OUT_OF_ORDER = 'achat payé dans un autre ordre que son contrat'

/** `named`: each row is listed, for someone to look at, rather than only counted. */
const APART = {
  cent: { label: "écart d'un centime", one: 'engagement' },
  oldest: {
    label: 'échéancier en désordre, la plus ancienne ligne due passe en premier',
    one: 'engagement',
    named: true,
  },
  bounds: { label: "d'avant les bornes, l'engagement reste corrigeable", one: 'valeur', named: true },
  order: { label: OUT_OF_ORDER, one: 'achat', named: true },
  orderMonths: { label: OUT_OF_ORDER, one: 'mois', named: true },
  aboveExpense: { label: 'parts au-dessus de leur dépense', one: 'dépense', named: true },
  aboveShare: { label: 'remboursements au-dessus de leur part', one: 'part', named: true },
  offPlan: { label: 'plan qui ne fait pas sa part', one: 'part', named: true },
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

/** What each movement costs once what came back is deducted, and what its row says came back. */
function compareNets(old, now, on) {
  const purchaseOf = new Map(
    [...on.reordered.values()].flatMap((purchase) => purchase.payments.map(({ id }) => [id, purchase])),
  )
  const apart = new Set()
  const ids = union(...[old, now].flatMap(({ nets, returned }) => [Object.keys(nets), Object.keys(returned)]))
  for (const id of ids) {
    if (old.nets[id] === now.nets[id] && isDeepStrictEqual(old.returned[id], now.returned[id])) continue
    if (purchaseOf.has(id)) apart.add(purchaseOf.get(id))
    else on.gap(`movement ${id}`)
  }
  for (const { id, payments } of apart)
    on.apart('order', `engagement ${id}, ${count(payments.length, 'mouvement')}`)
}

/** What is still owed, claim by claim, and the order they are shown in. */
function compareClaims(old, now, on) {
  const [olds, news] = [byId(old.claims), byId(now.claims)]
  const [was, is] = [[...olds.keys()], [...news.keys()]]
  for (const id of union(was, is))
    if (!isDeepStrictEqual(olds.get(id), news.get(id))) on.gap(`advance_share ${id}`)
  if (was.length === is.length && was.every((id) => news.has(id)) && !isDeepStrictEqual(was, is))
    on.gap("l'ordre des créances")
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

/** What falls next is the oldest line due, where the order of the contract said another. */
const fallsOnOldest = ({ progress, oldestDue }) =>
  Boolean(oldestDue) && isDeepStrictEqual(oldestDue, { dueOn: progress.nextDueOn, amount: progress.amount })

/** Lets what falls next change to the oldest line due, and nothing else beside it. */
const nextIsOldest =
  (...next) =>
  (was, is, _, now) => {
    const rest = (figure) => Object.entries(figure).filter(([key]) => !next.includes(key))
    return was && is && fallsOnOldest(now) && isDeepStrictEqual(rest(was), rest(is)) ? 'oldest' : undefined
  }

/** A financing costs a month what its next line does: the cost moves as that line does, within the two roundings. */
const costsOldest = (was, is, old, now) => {
  if (!old.progress || !fallsOnOldest(now)) return
  const ratio = now.progress.amount / old.progress.amount
  return Math.abs(is - was * ratio) <= 0.01 * (1 + ratio) ? 'oldest' : undefined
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
  [
    'Coût mensuel',
    perCommitment(
      ({ monthly }) => monthly,
      (...figures) => aCentOff(...figures) ?? costsOldest(...figures),
    ),
  ],
  ['Attendu en retour', perCommitment(({ expectedBack }) => expectedBack, aCentOff)],
  [
    'Avancement des financements',
    perCommitment(({ progress }) => progress, nextIsOldest('nextDueOn', 'amount')),
  ],
  [
    'Réserves et couvertures',
    perCommitment(({ reserve, coverage }) => ({ reserve, coverage }), coveredByOrder),
  ],
  ['Ce que disent les listes', perCommitment(({ listed }) => listed, nextIsOldest('nextDueOn'))],
]

const NOBODY = {
  ...{ accounts: [], curve: {}, months: [], commitments: [] },
  ...{ returned: {}, linked: {}, nets: {}, claims: [] },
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

/** The links of the movements that are gone, new, or lead elsewhere, by the id of the movement. */
const changedLinks = (old, now, elsewhere) =>
  union(Object.keys(old), Object.keys(now)).flatMap((id) => {
    const [was, is] = [old[id], now[id]]
    if (was === is) return []
    return [`movement ${id}, lien ${!is ? 'perdu' : was ? `vers ${elsewhere}` : 'ajouté'}`]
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

export function compare(before, after) {
  const [old, now] = [before.recoveries, after.recoveries]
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
