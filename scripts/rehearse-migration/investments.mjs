// What a person holds, in one shape whichever version reads it: by asset, by
// account, by line, by operation, and day by day.
//
// A version says it through its entries once it has them, and through the service
// of `packages/core` before. Neither asks a price to a source here: `read.mjs`
// cuts the network.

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

/** What each nature of holding comes to, in the order they are shown. */
export const massesOf = (masses) =>
  masses
    .map(({ nature, value, costBasis, gain, unpriced }) =>
      [nature, money(value), money(costBasis), money(gain), unpriced].join(' '),
    )
    .join(', ')

/** What names a line, in this reading and in a gap. */
export const lineName = ({ accountId, assetId }) => `compte ${accountId}, actif ${assetId}`

const accountOf = (held) => ({
  id: held.account.id,
  cash: money(held.cash),
  value: money(held.value),
  costBasis: money(held.costBasis),
  contributions: money(held.netContributions),
  performance: money(held.totalReturn),
  unpriced: held.unpriced,
  masses: massesOf(held.masses),
})

/** All the accounts at once: what the home page adds to the balances, and the split of the whole. */
const portfolioOf = ({ value, unpriced }, masses) => ({
  value: money(value),
  unpriced,
  masses: massesOf(masses),
  order: masses.flatMap(({ positions }) => positions.map(lineName)),
})

/** An asset, held or only followed: what it is, where its price comes from, and the last one. */
const assetOf = ({ id, name, nature, held, instrument, manualPrice, manualPricedOn }, price = null) => ({
  id,
  name,
  nature,
  held,
  instrument:
    instrument &&
    JSON.stringify([instrument.priceSource, instrument.priceSourceRef, instrument.name, instrument.isin]),
  price: fine(price),
  manualPrice: fine(manualPrice),
  manualPricedOn,
})

/** What is held of an asset, whether on one account or over them all. */
const heldOf = (position) => ({
  assetId: position.assetId,
  name: position.assetName,
  quantity: fine(position.quantity),
  averageCost: fine(position.averageCost),
  costBasis: money(position.costBasis),
  price: fine(position.price),
  pricedAt: position.pricedAt?.toISOString() ?? null,
  byHand: position.manualPrice,
  value: money(position.value),
  gain: money(position.gain),
  mass: position.nature,
})

const lineOf = (accountId, position) => ({ accountId, ...heldOf(position) })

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
export function milestonesOf(history) {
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
export const NOTHING_HELD = {
  accounts: [],
  portfolio: portfolioOf({ value: 0, unpriced: 0 }, []),
  assets: [],
  lines: [],
  wholes: [],
  operations: [],
  days: {},
  prices: {},
}

/** What is said of each day, `until` the last one: nothing of someone who never bought anything. */
async function daysOf(operations, windowOf, read) {
  if (!operations.length) return { days: {} }
  const dated = operations.map(({ operatedOn }) => operatedOn).sort()
  const window = windowOf(dated[0], dated.at(-1))
  const { worth, history } = await read(window)
  return {
    until: window.to,
    days: {
      value: byDay(worth, ({ value }) => money(value)),
      cash: byDay(worth, ({ cash }) => money(cash)),
      contributions: byDay(worth, ({ contributions }) => money(contributions)),
      ...(history && milestonesOf(history)),
    },
  }
}

/** The prices of each asset, by day. */
async function pricesOf(assets, read) {
  const prices = {}
  for (const { id } of assets) prices[id] = byDay(await read(id), ({ price }) => fine(price))
  return prices
}

const byService = (service) => async (context, windowOf) => {
  const { userId } = context
  const held = await service.portfolio(userId)
  const wholes = await service.positions(userId)
  const operations = (await service.listOperations(userId)).map(operationOf)
  const assets = await service.listAssets(userId)
  const lastPrices = await service.assetPrices(userId)
  const isHeld = new Set(wholes.map(({ assetId }) => assetId))
  return {
    accounts: held.map(accountOf),
    portfolio: portfolioOf(await service.holdingsValue(userId), service.holdingsByNature(held)),
    assets: assets.map((asset) =>
      assetOf({ ...asset, held: isHeld.has(asset.id) }, lastPrices.get(asset.id)),
    ),
    lines: held.flatMap(({ account, positions }) => positions.map((line) => lineOf(account.id, line))),
    wholes: wholes.map(heldOf),
    operations,
    prices: await pricesOf(assets, async (id) =>
      (await service.assetHistory(userId, id)).map(({ quotedOn, price }) => ({ day: quotedOn, price })),
    ),
    ...(await daysOf(operations, windowOf, async ({ from, to }) => {
      // Each values every day by itself, which takes longer than all the rest: both at once.
      const [worth, history] = await Promise.all([
        service.valuation(userId, from, to),
        service.valuationHistory(userId, from, to),
      ])
      return {
        worth: worth.map(({ holdings, ...day }) => ({ ...day, value: Number(day.cash) + Number(holdings) })),
        history,
      }
    })),
  }
}

/** The figures of a row an entry gives, without their currency: everything here is in euros. */
const bare = (row) =>
  Object.fromEntries(Object.entries(row).map(([name, figure]) => [name, figure?.amount ?? figure]))
const massIn = (mass) => ({ ...bare(mass), positions: mass.positions.map(bare) })

/** The most the entry gives at once. */
const PAGE = 500

async function everyOperation(application, context) {
  const all = []
  let after
  do {
    const page = await application.operations(context, { limit: PAGE, ...(after && { after }) })
    all.push(...page.operations)
    after = page.next
  } while (after)
  return all.map(({ amount, ...operation }) => operationOf({ ...operation, ...amount }))
}

const byEntries =
  (application, { holdingsValue, contributionSeries, sql }) =>
  async (context, windowOf) => {
    const { userId } = context
    const held = await application.portfolio(context, {})
    const operations = await everyOperation(application, context)
    const { assets } = await application.assets(context, {})
    return {
      byEntries: true,
      accounts: held.accounts.map(({ accountId, masses, ...account }) =>
        accountOf({ ...bare(account), account: { id: accountId }, masses: masses.map(massIn) }),
      ),
      portfolio: portfolioOf(await holdingsValue(userId), held.masses.map(massIn)),
      assets: assets.map(({ price, manual, ...asset }) =>
        assetOf(
          { ...asset, manualPrice: manual?.price.amount ?? null, manualPricedOn: manual?.on ?? null },
          price?.amount,
        ),
      ),
      lines: held.accounts.flatMap(({ accountId, positions }) =>
        positions.map((line) => lineOf(accountId, bare(line))),
      ),
      wholes: held.assets.map((asset) => heldOf(bare(asset))),
      operations,
      prices: await pricesOf(assets, async (id) =>
        (await application.assetPriceHistory(context, { id })).days.map(bare),
      ),
      ...(await daysOf(operations, windowOf, async (window) => {
        const { history, days } = await application.portfolioHistory(context, {
          ...{ ...window, days: true, refresh: false },
        })
        // The entry says what each day is worth, and not how much of it is cash.
        const accounts = held.accounts.map(({ accountId }) => accountId)
        const cash = new Map(
          (await contributionSeries(sql(), userId, window, accounts)).map(({ day, balance }) => [
            day,
            balance,
          ]),
        )
        const { step, milestones, ...picked } = history ?? {}
        return {
          worth: (days ?? []).map((day) => ({ ...bare(day), cash: cash.get(day.day) })),
          history: history && {
            ...{ step, milestones: milestones.map(bare) },
            ...Object.fromEntries(
              Object.entries(picked).map(([name, day]) => [name, day?.day ? bare(day) : day]),
            ),
          },
        }
      })),
    }
  }

/**
 * Reads what a person holds as this version does: `load` imports one of its
 * modules. `windowOf` gives the days to read from those of the first and of the
 * last operation. What the entries read is marked `byEntries`.
 */
export async function investmentsReader(application, load) {
  const service = await load('packages/core/src/services/investments.ts')
  if (!application.portfolio) return byService(service)
  const { contributionSeries } = await load('packages/ledger/src/index.ts')
  const { db: sql } = await load('packages/core/src/db/client.ts')
  return byEntries(application, { holdingsValue: service.holdingsValue, contributionSeries, sql })
}
