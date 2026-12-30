// What the migration changed on the copy: the figures each code gives before
// and after it, and every row, link by link.
//
// A gap names rows by their identifiers, a month or a day, never by what they
// hold: the result is pasted in a public pull request.
//
// Three differences are let through, told apart. A monthly figure one cent off,
// cost or expected back, is a rounding and not a loss. A financing whose lines
// still due do not follow their dates now falls next on the oldest of them. A
// commitment recorded before its name, its period or its schedule had bounds
// stays as it is. Everything else is a gap.

import { isDeepStrictEqual } from 'node:util'

/** `named`: each row is listed, for someone to look at, rather than only counted. */
const APART = {
  cent: { label: "écart d'un centime", one: 'engagement' },
  oldest: {
    label: 'échéancier en désordre, la plus ancienne ligne due passe en premier',
    one: 'engagement',
    named: true,
  },
  bounds: { label: "d'avant les bornes, l'engagement reste corrigeable", one: 'valeur', named: true },
}

/** An amount as Postgres writes it with two decimals, in cents. */
const cents = (amount) => BigInt(amount.replace('.', ''))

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

function compareMonths(old, now, on) {
  const key = ({ month, reading }) => `${month.slice(0, 7)} (${reading})`
  const figures = ({ expenseGross, expenseNet, income }) => [expenseGross, expenseNet, income].join(' ')
  const [was, is] = [old, now].map(({ months }) => new Map(months.map((m) => [key(m), figures(m)])))
  for (const month of union([...was.keys()], [...is.keys()]))
    if (was.get(month) !== is.get(month)) on.gap(month)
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
      const rule = was && is && apart(pick(was), pick(is), was, is)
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
  ['Réserves et couvertures', perCommitment(({ reserve, coverage }) => ({ reserve, coverage }))],
  ['Ce que disent les listes', perCommitment(({ listed }) => listed, nextIsOldest('nextDueOn'))],
]

const NOBODY = { accounts: [], curve: {}, months: [], commitments: [] }

/** One check on the figures of every person. */
function perPerson(title, before, after, comparePerson) {
  const check = { title, gaps: [], apart: {} }
  const now = new Map(after.people.map((person) => [person.userId, person]))
  for (const person of before.people)
    comparePerson(person, now.get(person.userId) ?? NOBODY, {
      gap: (what) => check.gaps.push(`${what}, utilisateur ${person.userId}`),
      apart: (rule, what) => {
        check.apart[rule] ??= []
        check.apart[rule].push(`${what}, utilisateur ${person.userId}`)
      },
    })
  return check
}

/** Which commitment each movement pays, and whether each paid line is settled by a movement that pays its own. */
function comparePayments({ payments: old }, { payments: now }) {
  const gaps = []
  for (const id of union(Object.keys(old.commitments), Object.keys(now.commitments))) {
    const [was, is] = [old.commitments[id], now.commitments[id]]
    if (was === is) continue
    gaps.push(`movement ${id}, lien ${!is ? 'perdu' : was ? 'vers un autre engagement' : 'ajouté'}`)
  }
  for (const id of now.astray)
    gaps.push(`financing_installment ${id}, réglée par un mouvement qui ne paie pas son engagement`)
  return { title: 'Paiements', gaps }
}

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
  return [
    perPerson('Soldes du jour', before, after, compareBalances),
    perPerson('Courbe des soldes', before, after, compareCurves),
    perPerson('Totaux mensuels', before, after, compareMonths),
    ...COMMITMENT_CHECKS.map(([title, check]) => perPerson(title, before, after, check)),
    comparePayments(before, after),
    ...compareRows(before, after),
  ]
}

export const isClean = (checks) => checks.every(({ gaps }) => gaps.length === 0)

const SHOWN = 20
const count = (n, one) => `${n} ${one}${n > 1 ? 's' : ''}`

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
