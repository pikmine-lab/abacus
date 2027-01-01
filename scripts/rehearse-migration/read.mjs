// What one version of abacus does on the copy, by its own code: `main.mjs`
// starts this file once per version and per task, and gives it the folder of
// that version. Its own process, because each version brings its own modules.
//
// The figures are those of the functions the interfaces end up calling, not of
// queries rewritten here. Both versions are read through the same ones, but for
// the claims (`recoveries.mjs`) and the investments (`investments.mjs`), which each
// reads its own way.

import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { refusedValues } from './bounds.mjs'
import { readCommitments } from './commitments.mjs'
import { investmentsReader } from './investments.mjs'
import { describe } from './processes.mjs'
import { claimsReader, readMovements, readNets } from './recoveries.mjs'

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

/**
 * A day mistyped centuries away would draw millions of points: what precedes the
 * window counts on its first day. It ends before the ten years after today that the
 * history of a portfolio goes to, so that no version cuts it shorter than another.
 */
function windowOf(today, first, last) {
  const year = Number(today.slice(0, 4))
  const [floor, ceiling] = [`${year - 20}-01-01`, `${year + 9}-12-31`]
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

/** The figures of one person, by the code of the version loaded. */
async function figuresOf({ application, reports, claimsOf, heldOf }, context) {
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
    commitments: await readCommitments(application, context),
    ...(await readMovements(application, context)),
    nets: await readNets(reports, userId, window),
    claims: await claimsOf(context),
    held: await heldOf(context, (first, newest) => windowOf(today, first, newest > last ? newest : last)),
  }
}

/** An entry may ask a source for a rate and store it: the copy is read at the rates it holds, and stays as it is. */
function goOffline() {
  globalThis.fetch = async () => {
    throw new Error('a rehearsal asks no source')
  }
}

async function loadVersion() {
  goOffline()
  const application = await load('packages/application/src/index.ts')
  const { db } = await load('packages/core/src/db/client.ts')
  const reports = await load('packages/core/src/services/reports.ts')
  const claimsOf = await claimsReader(application, load)
  const heldOf = await investmentsReader(application, load)
  return { application, reports, claimsOf, heldOf, sql: db() }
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
  // Some figures are read on the day it is, whatever the day given: still the same one here, it was for both versions.
  for (const { userId, today } of readBefore)
    if ((await version.application.contextFor(userId)).today !== today) return { dayChanged: true }
  return { people, values: await refusedValues(version.sql, version.application) }
}

/** Leaving before it is gone would cut a long answer: what one version reads holds years of prices. */
const answer = (message) => new Promise((sent) => process.send(message, sent))

process.once('message', async (input) => {
  try {
    await answer({ result: await { migrate, before, after }[task](input) })
  } catch (error) {
    await answer({ failed: describe(error) })
  } finally {
    const { closeDb } = await load('packages/platform/src/database.ts')
    await closeDb()
    process.disconnect()
  }
})
