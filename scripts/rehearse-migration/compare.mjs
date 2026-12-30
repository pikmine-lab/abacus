// What the migration changed on the copy: the figures each code gives before
// and after it, and every row, link by link.
//
// A gap names rows by their identifiers, a month or a day, never by what they
// hold: the result is pasted in a public pull request.
//
// Two differences are expected, and each has to be explained to the cent to
// count as such. Everything else is a gap.
// - V1: the curve of an investment account counts the money of its operations.
//   The new curve is then what the old code gave to a balance check that day.
// - V6: an opening counts from its day. An account opened ahead of today is
//   then worth its opening less in the list of accounts.

const EXPECTED = {
  V1: "la courbe d'un compte de placement compte l'argent de ses opérations",
  V6: "une ouverture datée dans le futur ne compte qu'à partir de son jour",
}

/** An amount as Postgres writes it with two decimals, in cents. */
const cents = (amount) => BigInt(amount.replace('.', ''))

const byId = (rows) => new Map(rows.map((row) => [row.id, row]))
const union = (...lists) => [...new Set(lists.flat())]

function compareBalances(old, now, on) {
  const [olds, news] = [byId(old.accounts), byId(now.accounts)]
  for (const id of union([...olds.keys()], [...news.keys()])) {
    const [was, is] = [olds.get(id), news.get(id)]
    if (was && is && was.balance === is.balance) continue
    const ahead = was?.openedOn > old.today
    if (is && ahead && cents(was.balance) - cents(is.balance) === cents(was.opening)) on.expected('V6')
    else on.gap(`compte ${id}`)
  }
}

function compareCurves(old, now, on) {
  for (const id of union(Object.keys(old.curve), Object.keys(now.curve))) {
    const [was, is] = [old.curve[id], now.curve[id]]
    if (!was || !is || was.length !== is.length) {
      on.gap(`compte ${id}`)
      continue
    }
    const changed = was.flatMap((balance, i) => (balance === is[i] ? [] : [i]))
    const unexplained = changed.find((i) => old.checked[id]?.[i] !== is[i])
    if (unexplained !== undefined) on.gap(`compte ${id} à partir du ${old.days[unexplained]}`)
    else if (changed.length) on.expected('V1')
  }
}

function compareMonths(old, now, on) {
  const key = ({ month, reading }) => `${month.slice(0, 7)} (${reading})`
  const figures = ({ expenseGross, expenseNet, income }) => [expenseGross, expenseNet, income].join(' ')
  const [was, is] = [old, now].map(({ months }) => new Map(months.map((m) => [key(m), figures(m)])))
  for (const month of union([...was.keys()], [...is.keys()]))
    if (was.get(month) !== is.get(month)) on.gap(month)
}

const NOBODY = { accounts: [], curve: {}, checked: {}, months: [] }

/** One check on the figures of every person. */
function perPerson(title, before, after, comparePerson) {
  const check = { title, gaps: [], expected: {} }
  const now = new Map(after.people.map((person) => [person.userId, person]))
  for (const person of before.people)
    comparePerson(person, now.get(person.userId) ?? NOBODY, {
      gap: (what) => check.gaps.push(`${what}, utilisateur ${person.userId}`),
      expected: (rule) => {
        check.expected[rule] = (check.expected[rule] ?? 0) + 1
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
    { title: 'Liens', gaps: links, expected: {} },
    { title: 'Autres valeurs enregistrées', gaps: values, expected: {} },
  ]
}

export function compare(before, after) {
  return [
    perPerson('Soldes du jour', before, after, compareBalances),
    perPerson('Courbe des soldes', before, after, compareCurves),
    perPerson('Totaux mensuels', before, after, compareMonths),
    ...compareRows(before, after),
  ]
}

export const isClean = (checks) => checks.every(({ gaps }) => gaps.length === 0)

const SHOWN = 20
const count = (n, one) => `${n} ${one}${n > 1 ? 's' : ''}`

/** Each check in a line, then its gaps. `none` and `some` are how a check that compares nothing says it. */
export function report(checks) {
  return checks
    .flatMap(({ title, gaps, expected = {}, none = 'identique', some = 'écart' }) => [
      `${title} : ${gaps.length ? count(gaps.length, some) : none}`,
      ...gaps.slice(0, SHOWN).map((gap) => `  ${gap}`),
      ...(gaps.length > SHOWN ? [`  et ${count(gaps.length - SHOWN, 'autre')}`] : []),
      ...Object.entries(expected).map(
        ([rule, accounts]) => `  attendu, ${rule} (${EXPECTED[rule]}) : ${count(accounts, 'compte')}`,
      ),
    ])
    .join('\n')
}
