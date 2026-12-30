// What one version of abacus does on the copy, by its own code: `main.mjs`
// starts this file once per version and per task, and gives it the folder of
// that version. Its own process, because each version brings its own modules.
//
// The figures are those of the functions the interfaces end up calling, not of
// queries rewritten here. Both versions are read through the same ones, until a
// migration to rehearse changes what one of them calls.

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

/** No source is asked: a foreign amount reads the last rate the copy holds. */
const noHistory = async () => []

/**
 * What the commitment screens compute, commitment by commitment. Both versions
 * read it from `core`.
 */
async function commitmentsOf(commitments, userId, today) {
  const pending = {}
  for (const occurrence of await commitments.pendingOccurrencesOn(userId, today, today)) {
    const { commitment, dueOn, amount, accountId, ahead } = occurrence
    pending[commitment.id] ??= []
    pending[commitment.id].push([dueOn, amount.toFixed(2), accountId, ahead].join(' '))
  }
  const listed = await commitments.listCommitmentsWithProgress(userId, false, noHistory)
  return listed.map((commitment) => {
    const { id, progress, reserve, nextDueOn } = commitment
    return {
      id,
      // Two of one day come in no order that means anything.
      pending: (pending[id] ?? []).sort(),
      monthly: commitments.monthlyEquivalentEur(commitment).toFixed(2),
      expectedBack: commitments.monthlyExpectedRefundEur(commitment).toFixed(2),
      progress: progress && {
        paid: progress.paidInstallments,
        paidTotal: progress.paidTotal,
        remainingDue: progress.remainingDue,
        nextDueOn,
        nextAmount: progress.nextAmount,
      },
      reserve,
      coverage: progress?.coverage ?? null,
      // What a list says of it besides its figures: most of it is computed on
      // read, so the comparison of stored rows does not cover it.
      listed: {
        nextDueOn,
        accountId: commitment.accountId,
        nextAccountMove: commitment.nextAccountMove,
        cancelledOn: commitment.cancelledOn,
        settledOn: commitment.settledOn,
        cardId: commitment.cardId,
        assetId: commitment.assetId,
        targetAccountId: commitment.targetAccountId,
        remainingDueEur: progress?.remainingDueEur ?? null,
      },
    }
  })
}

/** The figures of one person, by the code of the version loaded. */
async function figuresOf({ application, reports, commitments }, context) {
  const { userId, today } = context
  const accounts = await application.accounts(context, {})
  const [newest] = (await application.movements(context, { limit: 1 })).movements
  const last = [today, newest?.happenedOn, ...accounts.map(({ openedOn }) => openedOn)]
    .filter(Boolean)
    .sort()
    .at(-1)
  const window = windowOf(today, (await reports.firstDeclaredDay(userId)) ?? today, last)
  const points = await application.dailyBalance(context, window)
  return {
    userId,
    today,
    window,
    days: [...new Set(points.map(({ day }) => day))],
    accounts: accounts.map(({ id, balance }) => ({ id, balance: balance.amount })),
    curve: curvesOf(points, ({ balance }) => balance.amount),
    months: await monthsOf(reports, userId, window),
    commitments: await commitmentsOf(commitments, userId, today),
  }
}

async function loadVersion() {
  const application = await load('packages/application/src/index.ts')
  const { db } = await load('packages/core/src/db/client.ts')
  const reports = await load('packages/core/src/services/reports.ts')
  const commitments = await load('packages/core/src/services/commitments.ts')
  return { application, reports, commitments, sql: db() }
}

async function before() {
  const version = await loadVersion()
  const people = []
  for (const { id } of await version.sql`select id from auth_user order by id`)
    people.push(await figuresOf(version, await version.application.contextFor(id)))
  return people
}

/** The same figures on the migrated copy, on the day each person was first read. */
async function after(readBefore) {
  const version = await loadVersion()
  const people = []
  for (const { userId, today } of readBefore)
    people.push(await figuresOf(version, { ...(await version.application.contextFor(userId)), today }))
  return { people, refused: await refusedValues(version.sql, version.application) }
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
