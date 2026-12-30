// What the migration changed on the copy: the figures each code gives before
// and after it, and every row, link by link.
//
// A gap names rows by their identifiers, a month or a day, never by what they
// hold: the result is pasted in a public pull request.
//
// One difference is let through, counted apart: a monthly figure one cent off,
// cost or expected back, which is a rounding and not a loss. Everything else is
// a gap.

import { isDeepStrictEqual } from 'node:util'

const APART = { cent: { label: "écart d'un centime", one: 'engagement' } }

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

/** One figure of each commitment, picked by `pick`. `apart` names the rule that lets a difference through. */
const perCommitment =
  (pick, apart = () => undefined) =>
  (old, now, on) => {
    const [olds, news] = [byId(old.commitments), byId(now.commitments)]
    for (const id of union([...olds.keys()], [...news.keys()])) {
      const [was, is] = [olds.get(id), news.get(id)]
      if (was && is && isDeepStrictEqual(pick(was), pick(is))) continue
      const rule = was && is && apart(pick(was), pick(is))
      if (rule) on.apart(rule)
      else on.gap(`engagement ${id}`)
    }
  }

const aCentOff = (was, is) => {
  const difference = cents(is) - cents(was)
  return difference === 1n || difference === -1n ? 'cent' : undefined
}

const COMMITMENT_CHECKS = [
  ['Échéances en attente', perCommitment(({ pending }) => pending)],
  ['Coût mensuel', perCommitment(({ monthly }) => monthly, aCentOff)],
  ['Attendu en retour', perCommitment(({ expectedBack }) => expectedBack, aCentOff)],
  ['Avancement des financements', perCommitment(({ progress }) => progress)],
  ['Réserves et couvertures', perCommitment(({ reserve, coverage }) => ({ reserve, coverage }))],
  ['Ce que disent les listes', perCommitment(({ listed }) => listed)],
]

const NOBODY = { accounts: [], curve: {}, months: [], commitments: [] }

/** One check on the figures of every person. */
function perPerson(title, before, after, comparePerson) {
  const check = { title, gaps: [], apart: {} }
  const now = new Map(after.people.map((person) => [person.userId, person]))
  for (const person of before.people)
    comparePerson(person, now.get(person.userId) ?? NOBODY, {
      gap: (what) => check.gaps.push(`${what}, utilisateur ${person.userId}`),
      apart: (rule) => {
        check.apart[rule] = (check.apart[rule] ?? 0) + 1
      },
    })
  return check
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
    ...compareRows(before, after),
  ]
}

export const isClean = (checks) => checks.every(({ gaps }) => gaps.length === 0)

const SHOWN = 20
const count = (n, one) => `${n} ${one}${n > 1 ? 's' : ''}`

/** Each check in a line, then its gaps. `none` and `some` are how a check that compares nothing says it. */
export function report(checks) {
  return checks
    .flatMap(({ title, gaps, apart = {}, none = 'identique', some = 'écart' }) => [
      `${title} : ${gaps.length ? count(gaps.length, some) : none}`,
      ...gaps.slice(0, SHOWN).map((gap) => `  ${gap}`),
      ...(gaps.length > SHOWN ? [`  et ${count(gaps.length - SHOWN, 'autre')}`] : []),
      ...Object.entries(apart).map(
        ([rule, n]) => `  à part, ${APART[rule].label} : ${count(n, APART[rule].one)}`,
      ),
    ])
    .join('\n')
}
