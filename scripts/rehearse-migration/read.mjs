// What one version of abacus does on the copy, by its own code: `main.mjs`
// starts this file once per version and per task, and gives it the folder of
// that version. Its own process, because each version brings its own modules.
//
// The figures are those of the functions the interfaces end up calling, not of
// queries rewritten here. The next migration to rehearse changes what each
// version calls: `before` is the code in service, `after` that of the branch.

import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { refusedValues } from './bounds.mjs'
import { describe } from './processes.mjs'

const [folder, task] = process.argv.slice(2)
// Node resolves links: an address through one would load a module twice, each with its own connection.
const load = (path) => import(pathToFileURL(join(realpathSync(folder), path)).href)

/** Applies the migrations of this version, and says how long they took. */
async function migrate() {
  const { migrate } = await load('packages/platform/src/migrate.ts')
  const start = performance.now()
  const applied = await migrate()
  return { applied, milliseconds: Math.round(performance.now() - start) }
}

/** A day mistyped centuries away would draw millions of points: what precedes the window counts on its first day. */
function windowOf(today, first, last) {
  const year = Number(today.slice(0, 4))
  const [floor, ceiling] = [`${year - 20}-01-01`, `${year + 10}-12-31`]
  return { from: first < floor ? floor : first, to: last > ceiling ? ceiling : last }
}

function curvesOf(points, balanceOf) {
  const curve = {}
  for (const point of points) {
    curve[point.accountId] ??= []
    curve[point.accountId].push(balanceOf(point))
  }
  return curve
}

/** The months of both readings: a movement counts on its day in one, in the month it is about in the other. */
async function monthsOf({ monthlyFlows }, userId, { from, to }) {
  const months = []
  for (const reading of ['cash', 'accrual'])
    for (const month of await monthlyFlows(userId, from, to, reading)) months.push({ reading, ...month })
  return months
}

async function before() {
  const { db } = await load('packages/core/src/db/client.ts')
  const { currentDayOf } = await load('packages/core/src/services/day.ts')
  const { listAccountsWithBalance } = await load('packages/core/src/db/datasources/accounts.ts')
  const { accountBalance, listMovements } = await load('packages/core/src/db/datasources/movements.ts')
  const reports = await load('packages/core/src/services/reports.ts')
  const sql = db()

  const people = []
  for (const { id: userId } of await sql`select id from auth_user order by id`) {
    const today = await currentDayOf(userId)
    const accounts = await listAccountsWithBalance(sql, userId, today)
    const [newest] = await listMovements(sql, userId, { limit: 1 })
    const last = [today, newest?.happenedOn, ...accounts.map(({ openedOn }) => openedOn)]
      .filter(Boolean)
      .sort()
      .at(-1)
    const window = windowOf(today, (await reports.firstDeclaredDay(userId)) ?? today, last)
    const points = await reports.balanceSeries(userId, window.from, window.to)
    const days = [...new Set(points.map(({ day }) => day))]

    // What this version gives to a balance check, operations included: what
    // the new curve has to show for its difference to be the expected one.
    const checked = {}
    for (const { id } of accounts.filter(
      ({ behavior, closedOn }) => behavior === 'investment' && !closedOn,
    )) {
      checked[id] = []
      for (const day of days) checked[id].push(await accountBalance(sql, id, day))
    }

    people.push({
      userId,
      today,
      window,
      days,
      accounts: accounts.map(({ id, balance, openingBalance, openedOn }) => ({
        id,
        balance,
        opening: openingBalance,
        openedOn,
      })),
      curve: curvesOf(points, ({ balance }) => balance),
      checked,
      months: await monthsOf(reports, userId, window),
    })
  }
  return people
}

async function after(readBefore) {
  const application = await load('packages/application/src/index.ts')
  const { db } = await load('packages/core/src/db/client.ts')
  const reports = await load('packages/core/src/services/reports.ts')

  const people = []
  for (const { userId, today, window } of readBefore) {
    const context = { ...(await application.contextFor(userId)), today }
    const accounts = await application.accounts(context, {})
    people.push({
      userId,
      accounts: accounts.map(({ id, balance }) => ({ id, balance: balance.amount })),
      curve: curvesOf(await application.dailyBalance(context, window), ({ balance }) => balance.amount),
      months: await monthsOf(reports, userId, window),
    })
  }
  return { people, refused: await refusedValues(db(), application) }
}

process.once('message', async (input) => {
  try {
    process.send({ result: await { migrate, before, after }[task](input) })
  } catch (error) {
    process.send({ failed: describe(error) })
  } finally {
    const { closeDb } = await load('packages/platform/src/database.ts')
    await closeDb()
    process.disconnect()
  }
})
