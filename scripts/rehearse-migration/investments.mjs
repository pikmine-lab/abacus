// What a person holds, in one shape whichever version reads it: by account, by
// line, by operation, and day by day.
//
// Both versions say it through the service of `packages/core`, which only reads
// what is stored: no price is asked to a source.

/**
 * A figure at that many decimals, whether a version gives a number or a text. A
 * quantity holds more digits than a number, so a text is never turned into one.
 */
function written(figure, decimals) {
  if (figure === null) return null
  const [whole, part = ''] = (typeof figure === 'number' ? figure.toFixed(decimals) : figure).split('.')
  const text = `${whole}.${part.padEnd(decimals, '0')}`
  // A sum of floating-point numbers that comes to nothing may be written with a sign.
  return /^-[0.]+$/.test(text) ? text.slice(1) : text
}
const money = (figure) => written(figure, 2)
/** A quantity, and the price of one unit. */
const fine = (figure) => written(figure, 8)

const accountOf = (held) => ({
  id: held.account.id,
  cash: money(held.cash),
  value: money(held.value),
  costBasis: money(held.costBasis),
  contributions: money(held.netContributions),
  performance: money(held.totalReturn),
  unpriced: held.unpriced,
})

const lineOf = (accountId, position) => ({
  accountId,
  assetId: position.assetId,
  quantity: fine(position.quantity),
  averageCost: fine(position.averageCost),
  costBasis: money(position.costBasis),
  price: fine(position.price),
  value: money(position.value),
  gain: money(position.gain),
  mass: position.nature,
})

const operationOf = (operation) => ({
  id: operation.id,
  accountId: operation.accountId,
  assetId: operation.assetId,
  type: operation.type,
  quantity: fine(operation.quantity),
  amount: money(operation.amount),
  currency: operation.currency,
  operatedOn: operation.operatedOn,
  note: operation.note,
  movementId: operation.movementId,
})

/** What each day says, by day. */
const byDay = (rows, said, dayOf = ({ day }) => day) =>
  Object.fromEntries(rows.map((row) => [dayOf(row), said(row)]))

/** The days an interface picks out of a history, each with its figures. */
function milestonesOf(history) {
  const said = ({ value, contributions, performance }) =>
    [history.step, money(value), money(contributions), money(performance)].join(' ')
  const { start, end, high, low, milestones } = history
  return {
    start: byDay([start], said),
    end: byDay([end], said),
    high: byDay([high], said),
    low: byDay([low], said),
    milestones: byDay(milestones, said),
  }
}

/** What is said of someone who holds nothing and never did. */
export const NOTHING_HELD = { accounts: [], lines: [], operations: [], days: {}, prices: {} }

/**
 * Reads what a person holds as this version does: `load` imports one of its
 * modules. `windowOf` gives the days to read from those of the first and of the
 * last operation.
 */
export async function investmentsReader(load) {
  const service = await load('packages/core/src/services/investments.ts')
  return async ({ userId }, windowOf) => {
    const held = await service.portfolio(userId)
    const operations = (await service.listOperations(userId)).map(operationOf)
    const prices = {}
    for (const { id } of await service.listAssets(userId))
      prices[id] = byDay(
        await service.assetHistory(userId, id),
        ({ price }) => fine(price),
        ({ quotedOn }) => quotedOn,
      )
    const said = {
      accounts: held.map(accountOf),
      lines: held.flatMap(({ account, positions }) => positions.map((line) => lineOf(account.id, line))),
      operations,
      days: {},
      prices,
    }
    if (!operations.length) return said

    const dated = operations.map(({ operatedOn }) => operatedOn).sort()
    const { from, to } = windowOf(dated[0], dated.at(-1))
    // Each values every day by itself, which takes longer than all the rest: both at once.
    const [worth, history] = await Promise.all([
      service.valuation(userId, from, to),
      service.valuationHistory(userId, from, to),
    ])
    said.days = {
      value: byDay(worth, ({ cash, holdings }) => money(Number(cash) + Number(holdings))),
      cash: byDay(worth, ({ cash }) => money(cash)),
      contributions: byDay(worth, ({ contributions }) => money(contributions)),
      ...(history && milestonesOf(history)),
    }
    return said
  }
}
