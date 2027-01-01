import {
  type Amount,
  assetPriceHistory,
  assets as assetsOf,
  type Context,
  correctOperation,
  decimalText,
  declareAsset,
  deleteOperation,
  instrumentVenues,
  type OperationRead,
  operations as operationsOf,
  portfolio,
  portfolioHistory,
  recordOperations,
  renameAsset,
  searchInstruments,
  setAssetPrice,
  stopFollowing,
  type ValuationDayRead,
} from '@abacus/application'
import {
  DEFAULT_OPERATION_SORT,
  DEFAULT_POSITION_SORT,
  OPERATION_SORTS,
  POSITION_SORTS,
} from '@abacus/application/vocabulary'
import { resolveSort } from '@abacus/core/domain/sort'
import type { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'
import { listsFor, requireAccountByName, requireAssetByName } from '../resolve.ts'
import { amountText } from './movements.ts'
import {
  clearable,
  fail,
  isoDate,
  MAX_WINDOW_DAYS,
  ok,
  orderedBy,
  run,
  sortDirection,
  windowProblem,
} from './shared.ts'

/**
 * A stored price as a decimal string: the cents always written, the places a
 * price carries beyond them kept ("709.07", "0.12345678"), the padding of the
 * column dropped. Read on the string, so nothing passes through a float.
 */
function priceText(stored: string): string {
  const [whole, fraction = ''] = stored.split('.')
  return `${whole}.${fraction.replace(/0+$/, '').padEnd(2, '0')}`
}

const numberOf = ({ amount }: Amount) => Number(amount)
const numberOrNull = (amount: Amount | null) => (amount === null ? null : numberOf(amount))

const milestone = ({ day, value, contributions, performance }: ValuationDayRead) => ({
  day,
  value: numberOf(value),
  contributions: numberOf(contributions),
  performance: numberOf(performance),
})

/** How many operations one declaration takes, and one page of the list gives. */
const MAX_OPERATIONS = 500

export function registerInvestmentTools(server: McpServer, context: Context): void {
  const { userId } = context
  server.registerTool(
    'manage_assets',
    {
      description:
        "Manages what the user holds on their investment accounts: a listed asset (an ETF, a share, a crypto) or one priced by hand (unlisted shares, an SCPI, a property). Take the source and reference of a listed one from search_instruments, never from memory: an invented ticker produces a holding whose price never updates. The official name of a listed one always comes from its source, and reads as its reference until a first price is read. Actions: list, create, rename, set_price (a hand-typed price, and only for an asset with no source, since a listed one takes the market's; one older than the latest joins the history and leaves the current price, which the answer gives), history (the prices known for one asset, day by day, as its page draws it: the daily closes of a listed one, the prices typed by hand for the others; decimal strings in euros, a foreign quote being converted at the rate of its day; between from and to, at most 366 days per call, and without them the 366 days that end on its latest price). Omit the source at creation for whatever no source quotes, and give `nature` instead: it is the mass the holding is read under (shares, funds, property), and nothing else can state it, where a listed asset is typed by its own source. One instrument can only be held under one name: a second name for it would split the position in half.",
      inputSchema: z.object({
        action: z.enum(['list', 'create', 'rename', 'set_price', 'unfollow', 'history']),
        name: z
          .string()
          .optional()
          .describe('create: the name to hold it under; rename/set_price/history: the asset concerned'),
        newName: z.string().optional().describe('rename: the corrected name'),
        price: z.number().nonnegative().optional().describe('set_price: what one unit is worth'),
        pricedOn: isoDate.optional().describe('set_price: the day that price is from'),
        from: isoDate.optional().describe('history: YYYY-MM-DD, the first day. With to'),
        to: isoDate.optional().describe('history: YYYY-MM-DD, the last day, included. With from'),
        source: z
          .enum(['yahoo', 'coingecko'])
          .optional()
          .describe('create: where its price comes from. Omit for an asset priced by hand'),
        reference: z
          .string()
          .optional()
          .describe(
            'create: its reference at that source: a Yahoo symbol ("CW8.PA") or a CoinGecko id ("bitcoin")',
          ),
        kind: z
          .enum(['security', 'equity', 'fund', 'crypto'])
          .optional()
          .describe(
            'create: what the source says it is, required as soon as a source is given. Pass back what search_instruments returned; "security" means the source has not said, and it types itself at the next price read',
          ),
        nature: z
          .enum(['equity', 'fund', 'bond', 'real_estate', 'other'])
          .optional()
          .describe(
            'create without a source: the mass it belongs to, which only the user can say. Defaults to other',
          ),
        description: z
          .string()
          .optional()
          .describe('create: not kept, the official name always comes from the source. Leave it out'),
        isin: z
          .string()
          .optional()
          .describe(
            'create: its ISIN when known, the one unambiguous identifier of a fund. Pass what search_instruments returned, or what the user read in their bank. A malformed one is left out, and the asset declared without it',
          ),
      }),
    },
    async (a) =>
      run(async () => {
        if (a.action === 'list') {
          const { assets } = await assetsOf(context, {})
          return ok(
            assets.map((asset) => ({
              name: asset.name,
              // Held or merely followed, and what it is worth: an AI could see
              // neither, so it could not tell a watchlist from a portfolio.
              status: asset.held ? 'held' : 'followed',
              // The mass it is read under, resolved: from its instrument when
              // one quotes it, from the user's own declaration otherwise.
              nature: asset.nature,
              price: asset.price ? numberOf(asset.price) : undefined,
              pricing: asset.instrument
                ? {
                    source: asset.instrument.priceSource,
                    reference: asset.instrument.priceSourceRef,
                    description: asset.instrument.name,
                    isin: asset.instrument.isin ?? undefined,
                  }
                : asset.manual
                  ? `priced by hand: ${asset.manual.price.amount} on ${asset.manual.on}`
                  : 'priced by hand, no price given yet',
            })),
          )
        }
        if (!a.name) return fail(`${a.action} requires name.`)
        if (a.action === 'rename') {
          if (!a.newName) return fail('rename requires newName: the corrected name.')
          const target = await requireAssetByName(userId, a.name)
          const { asset } = await renameAsset(context, { id: target.id, name: a.newName })
          return ok({ assetId: asset.id, name: asset.name })
        }
        if (a.action === 'history') {
          if ((a.from === undefined) !== (a.to === undefined))
            return fail('Give both from and to, or neither.')
          const problem = a.from && a.to ? windowProblem(a.from, a.to) : null
          if (problem) return fail(problem)
          const target = await requireAssetByName(userId, a.name)
          const { days } = await assetPriceHistory(context, {
            id: target.id,
            ...(a.from && a.to ? { from: a.from, to: a.to } : { lastDays: MAX_WINDOW_DAYS }),
          })
          return ok({
            asset: target.name,
            currency: 'EUR',
            days: days.map(({ day, price }) => ({ day, price: priceText(price.amount) })),
          })
        }
        if (a.action === 'unfollow') {
          const target = await requireAssetByName(userId, a.name)
          await stopFollowing(context, { id: target.id })
          return ok({ unfollowed: target.name })
        }
        if (a.action === 'set_price') {
          if (a.price === undefined || !a.pricedOn)
            return fail('set_price requires price and pricedOn: a price is always dated.')
          const target = await requireAssetByName(userId, a.name)
          const { asset } = await setAssetPrice(context, {
            id: target.id,
            price: decimalText(a.price),
            on: a.pricedOn,
          })
          const shown = asset.manual!
          return ok({ name: asset.name, price: numberOf(shown.price), on: shown.on })
        }
        if (a.source && !a.reference)
          return fail(
            `create with source ${a.source} requires reference: its symbol or id at that source. Omit both for an asset priced by hand.`,
          )
        if (a.source && !a.kind)
          return fail('create with a source requires kind: pass back what search_instruments returned.')
        if (a.source && a.nature)
          return fail(
            'A quoted asset is typed by its price source: pass kind, not nature. Nature is for what no source quotes.',
          )
        const { asset } = await declareAsset(context, {
          name: a.name,
          instrument: a.source
            ? {
                kind: a.kind!,
                priceSource: a.source,
                priceSourceRef: a.reference!,
                name: a.name,
                isin: a.isin,
              }
            : undefined,
          nature: a.source ? undefined : a.nature,
        })
        return ok({ assetId: asset.id, name: asset.name, pricedByHand: asset.instrumentId === null })
      }),
  )

  server.registerTool(
    'record_investment_operations',
    {
      description:
        "Records what happens inside an investment account: a purchase, a sale, a dividend received, account fees. Not for moving money in or out of that account: funding a PEA or taking cash back out is a plain internal transfer (declare_movements), and buying inside it is an operation. That separation is the model, not a detail: a purchase is not an expense, it changes the form of the money. Amounts are always positive and are what really left or entered the account, order fees included, so the average cost matches the broker's. When the user gives a price a share rather than a total (which is what a broker shows, as the average acquisition price), pass unitPrice and let the total be computed: never derive a total from a valuation minus a gain, because the valuation uses our price and the gain theirs, and the difference would settle into the cost basis for good. Assets are named, and must exist (manage_assets). The dates decide what is held: a sale dated before the purchase that covers it is refused, whatever the order of the lines, and only lines of the same day count in the order given, so put a purchase before the sale it covers. Unlike declare_movements, the batch, 500 operations at most, is one declaration: if a line is refused nothing is recorded, because a purchase and the fee that came with it are one event.",
      inputSchema: z.object({
        operations: z
          .array(
            z.object({
              date: isoDate,
              account: z
                .string()
                .describe('Investment account name (a PEA, a securities account, a crypto account)'),
              type: z
                .enum(['buy', 'sell', 'dividend', 'fee'])
                .describe(
                  'buy/sell: moves a quantity of an asset; dividend: cash paid by an asset; fee: account fees (custody), not order fees, which belong in the buy amount',
                ),
              asset: z
                .string()
                .optional()
                .describe('Asset name. Required for buy, sell and dividend; omit on account fees'),
              quantity: z.number().positive().optional().describe('buy/sell only: how many units moved'),
              amount: z
                .number()
                .positive()
                .optional()
                .describe(
                  'What left or entered the account, order fees included, always positive. Give this or unitPrice, never both',
                ),
              unitPrice: z
                .number()
                .positive()
                .optional()
                .describe(
                  'buy/sell: the price of one unit, which is what a broker displays as the average acquisition price. The total is computed from the quantity. Use it whenever the user gives a price a share, and never multiply it yourself',
                ),
              note: z.string().optional(),
            }),
          )
          .min(1)
          .describe(`At most ${MAX_OPERATIONS} per call`),
      }),
    },
    async (a) =>
      run(async () => {
        if (a.operations.length > MAX_OPERATIONS)
          return fail(
            `At most ${MAX_OPERATIONS} operations per call, and nothing was recorded: send these ${a.operations.length} in several calls, the oldest first.`,
          )
        const lists = listsFor(userId)
        const resolved = await Promise.all(
          a.operations.map(async (o) => {
            const account = await requireAccountByName(userId, o.account, lists)
            const asset = o.asset ? await requireAssetByName(userId, o.asset, lists) : undefined
            return {
              accountId: account.id,
              asset: asset && { id: asset.id },
              type: o.type,
              quantity: amountText(o.quantity),
              amount: amountText(o.amount),
              unitPrice: amountText(o.unitPrice),
              operatedOn: o.date,
              note: o.note,
            }
          }),
        )
        const { operations: recorded } = await recordOperations(context, { operations: resolved })
        return ok({
          recorded: recorded.length,
          operations: recorded.map((o) => ({
            id: o.id,
            date: o.operatedOn,
            type: o.type,
            quantity: o.quantity ?? undefined,
            amount: numberOf(o.amount),
          })),
        })
      }),
  )

  server.registerTool(
    'search_instruments',
    {
      description:
        'Finds a listed instrument by anything the user knows it as: a name ("msci world"), a provider ("amundi", "ishares"), a ticker ("CW8.PA"), an ISIN ("FR0010315770"), or a coin name. Always search before declaring a holding with manage_assets: the reference has to be the source\'s exact one, and guessing a ticker creates an asset whose price will never update. Several listings of the same fund exist across venues, so use the venue and the price to pick the one the user actually holds, and ask them when it is not obvious. Each result is one fund rather than one quotation line, with a venue quoting it in euros when there is one: the issuer and the payout policy (accumulating or distributing) are what tell two trackers of the same index apart, and the ISIN is what the user can check against their bank. A venue quoting in another currency is fine: its price converts to euros at the day\'s rate, like a foreign movement. Only a result whose price could not be read at all is marked unavailable. When the retained venue has to be checked or changed, list_instrument_venues gives every venue of one fund.',
      inputSchema: z.object({
        query: z.string().min(2).max(200).describe('Name, provider, ticker, ISIN or coin name'),
      }),
    },
    async (a) =>
      run(async () => {
        const hits = await searchInstruments(context, { query: a.query })
        if (hits.length === 0)
          return fail(
            `Nothing found for "${a.query}". Try the provider and the index ("amundi msci world"), the ISIN, or the exact ticker.`,
          )
        return ok(
          hits.map((hit) => ({
            source: hit.source,
            reference: hit.reference,
            name: hit.name,
            kind: hit.kind,
            // What actually tells two trackers of one index apart, and what the
            // user can check against their bank: the web shows all three, so an
            // AI has to see them too or it cannot help choose.
            isin: hit.isin ?? undefined,
            issuer: hit.issuer ?? undefined,
            payout: hit.payout ?? undefined,
            venue: hit.venue ?? undefined,
            otherVenues: hit.otherVenues > 0 ? hit.otherVenues : undefined,
            price: hit.price ? Number(hit.price.amount) : undefined,
            currency: hit.currency ?? undefined,
            unavailable: hit.available ? undefined : `priced in ${hit.currency}, not holdable yet`,
          })),
        )
      }),
  )

  server.registerTool(
    'get_portfolio',
    {
      description:
        'What the user holds, account by account: the cash on each investment account, and every position with its quantity, its weighted average cost per unit (PMP, order fees included), what it cost, the last known price with the moment the market made it, what it is worth now and its unrealized gain. Two figures per account state their own method, and reading them any other way makes them wrong: `unrealizedGain` excludes dividends and fees, `totalReturn` includes both and is measured against `netContributions`, what movements put in net of what they took out. A position with no price is valued at nothing rather than estimated, and `totalReturn` then comes back null rather than understated. Each account also comes with `masses`, its positions grouped by nature (shares, funds, crypto, and what no market quotes) and already totalled, biggest first: that split is the allocation, the first thing a portfolio is read for, so answer it from there rather than adding positions up by nature yourself. A mass carrying `unpricedPositions` has that many positions with no price, so its `value` is that much short and its `unrealizedGain` comes back null; one where that count equals `positions` is not worth zero, nothing in it is priced at all. Prices are refreshed as this tool runs, within what each source allows: Euronext is 15 minutes delayed by licence, so never present a price as live, present it with its hour. An operation or a transfer dated ahead counts here from its day only, and a sale needs what it sells to be held on its own date. Positions come back biggest first inside each mass, the order the user sees on screen; sortBy reorders them and positionOrder repeats what was used.',
      inputSchema: z.object({
        account: z.string().optional().describe('Restrict to one investment account, by name'),
        sortBy: z
          .enum(['name', 'quantity', 'price', 'value', 'gain'])
          .optional()
          .describe(
            'How the positions inside each mass are ordered. Default value, biggest first, the order the user sees on screen',
          ),
        direction: sortDirection,
      }),
    },
    async (a) =>
      run(async () => {
        const wanted = a.account ? await requireAccountByName(userId, a.account) : null
        const sort = resolveSort(POSITION_SORTS, DEFAULT_POSITION_SORT, a.sortBy, a.direction)
        const { accounts: held } = await portfolio(context, { sort })
        const accounts = wanted ? held.filter((h) => h.accountId === wanted.id) : held
        return ok({
          positionOrder: orderedBy(sort),
          accounts: accounts.map((h) => ({
            account: h.name,
            cash: numberOf(h.cash),
            value: numberOf(h.value),
            costBasis: numberOf(h.costBasis),
            netContributions: numberOf(h.netContributions),
            totalReturn: numberOrNull(h.totalReturn),
            unpricedPositions: h.unpriced === 0 ? undefined : h.unpriced,
            masses: h.masses.map((m) => ({
              nature: m.nature,
              value: numberOf(m.value),
              costBasis: numberOf(m.costBasis),
              unrealizedGain: numberOrNull(m.gain),
              positions: m.positions.length,
              // Says how partial the value above is, and a mass where it equals
              // `positions` is not worth zero: nothing in it has a price.
              unpricedPositions: m.unpriced === 0 ? undefined : m.unpriced,
            })),
            positions: h.positions.map((p) => ({
              asset: p.assetName,
              nature: p.nature,
              quantity: Number(p.quantity),
              averageCost: numberOf(p.averageCost),
              costBasis: numberOf(p.costBasis),
              price: numberOrNull(p.price),
              pricedAt: p.pricedAt?.toISOString() ?? null,
              pricedByHand: p.manualPrice ? true : undefined,
              value: numberOrNull(p.value),
              unrealizedGain: numberOrNull(p.gain),
            })),
          })),
        })
      }),
  )

  server.registerTool(
    'get_portfolio_history',
    {
      description:
        'How the portfolio moved over a window, already totalled: where it started, where it ended, its best and worst day, and milestones in between. Use it for anything about evolution ("what has it made since March", "is it going up") — `get_portfolio` only knows the present. `performance` is the whole point: it is the value minus the net contributions, dividends and fees included, the same figure `get_portfolio` returns as `totalReturn`. Read it rather than the valuation, which jumps every time money comes in without anything having been earned. `step` says what one milestone covers: a day on a short window, the last known day of each month beyond, so a milestone is always a closing figure and never an average. `high` and `low` are measured on every day of the window, not on the milestones. Everything comes back in euros, for all investment accounts together. Two limits worth stating when you report: a position with no price counts as nothing, so the performance is understated rather than wrong, and the window never reaches back before the first operation.',
      inputSchema: z.object({
        from: isoDate.optional().describe('Start of the window; defaults to the first operation ever'),
        to: isoDate
          .optional()
          .describe('End of the window; defaults to today, and goes ten years ahead at most'),
      }),
    },
    async (a) =>
      run(async () => {
        const { history } = await portfolioHistory(context, { from: a.from, to: a.to })
        if (!history) return ok({ history: null, note: 'Nothing has been bought yet: no history to read.' })
        const { start, end, high, low, milestones, ...window } = history
        return ok({
          ...window,
          start: milestone(start),
          end: milestone(end),
          high: milestone(high),
          low: milestone(low),
          milestones: milestones.map(milestone),
        })
      }),
  )

  server.registerTool(
    'list_investment_operations',
    {
      description:
        'The operations declared on the investment accounts: what was bought, sold, received as a dividend or paid in fees. Read it to check what is already recorded before declaring more, or to find the operation behind a position. Most recent first unless sortBy says otherwise, and the answer repeats the order it used; with a limit, that order decides which rows come back at all, so sortBy: amount with limit 5 returns the five biggest operations and not the five latest.',
      inputSchema: z.object({
        account: z.string().optional().describe('Restrict to one investment account, by name'),
        sortBy: z
          .enum(['date', 'type', 'asset', 'quantity', 'amount'])
          .optional()
          .describe('What the list is ordered on. Default date, most recent first'),
        direction: sortDirection,
        limit: z.number().int().min(1).optional().describe('How many rows. Absent: all of them'),
      }),
    },
    async (a) =>
      run(async () => {
        const account = a.account ? await requireAccountByName(userId, a.account) : undefined
        const sort = resolveSort(OPERATION_SORTS, DEFAULT_OPERATION_SORT, a.sortBy, a.direction)
        const { limit = Number.POSITIVE_INFINITY } = a
        const operations: OperationRead[] = []
        for (let after: string | undefined; ; ) {
          const page = await operationsOf(context, {
            accountId: account?.id,
            sort,
            after,
            limit: Math.min(MAX_OPERATIONS, limit - operations.length),
          })
          operations.push(...page.operations)
          if (page.next === null || operations.length >= limit) break
          after = page.next
        }
        const assets = new Map((await assetsOf(context, {})).assets.map((as) => [as.id, as.name]))
        return ok({
          order: orderedBy(sort),
          operations: operations.map((o) => ({
            id: o.id,
            date: o.operatedOn,
            type: o.type,
            asset: o.assetId ? assets.get(o.assetId) : undefined,
            quantity: o.quantity ?? undefined,
            amount: numberOf(o.amount),
            note: o.note ?? undefined,
          })),
        })
      }),
  )

  server.registerTool(
    'fix_investment_operation',
    {
      description:
        'Corrects or deletes an operation already declared: a mistyped amount, a wrong quantity, the wrong date or the wrong account. This matters more than it looks: the amount feeds the weighted average cost, so a wrong one misstates the holding for as long as it is held. What cannot be corrected is the type (a purchase is not a sale) and the asset: those are a deletion and a new declaration, because that is what happened. Get the id from list_investment_operations, never from an older answer. An operation dated ahead counts in the positions from its day only. A sale dated before the purchase that covers it is refused, like any change that would leave a sale selling more than was held on its date: correct the sale first.',
      inputSchema: z.object({
        operationId: z.string().describe('Id from list_investment_operations'),
        action: z.enum(['correct', 'delete']),
        account: z
          .string()
          .optional()
          .describe('correct: move it to another investment account, by name, one that is not closed'),
        date: isoDate.optional().describe('correct: the day it really happened'),
        quantity: z.number().positive().optional().describe('correct: buy/sell only'),
        amount: z
          .number()
          .positive()
          .optional()
          .describe('correct: what really left or entered the account. This or unitPrice, never both'),
        unitPrice: z
          .number()
          .positive()
          .optional()
          .describe(
            "correct: the price of one unit, a broker's average acquisition price. The total is recomputed from the quantity, so this is the field to use when the user corrects a price a share",
          ),
        note: z.string().optional().describe('correct: "none" clears it'),
      }),
    },
    async (a) =>
      run(async () => {
        if (a.action === 'delete') {
          await deleteOperation(context, { id: a.operationId })
          return ok({ deleted: a.operationId })
        }
        const account = a.account ? await requireAccountByName(userId, a.account) : undefined
        const { operation: corrected } = await correctOperation(context, {
          id: a.operationId,
          accountId: account?.id,
          quantity: amountText(a.quantity),
          amount: amountText(a.amount),
          unitPrice: amountText(a.unitPrice),
          operatedOn: a.date,
          note: clearable(a.note),
        })
        return ok({
          id: corrected.id,
          date: corrected.operatedOn,
          type: corrected.type,
          quantity: corrected.quantity ?? undefined,
          amount: numberOf(corrected.amount),
        })
      }),
  )

  server.registerTool(
    'list_instrument_venues',
    {
      description:
        "Every venue quoting one fund, with its ticker, its place, its currency and its price. search_instruments returns one entry per fund and picks a euro line itself, which is right almost always: the same ETF quoted in Amsterdam, Milan and Frankfurt differs by about 0,01 %. Use this when that choice has to be checked or changed: the user reads a price that does not match, names a ticker that is not the one retained, or holds the line of a venue quoting in another currency. Pass the fund's exact name as search_instruments returned it. A foreign venue is holdable (its price converts to euros); only a venue whose price could not be read is marked unavailable.",
      inputSchema: z.object({
        fund: z.string().max(200).describe("The fund's exact name, as search_instruments returned it"),
      }),
    },
    async (a) =>
      run(async () => {
        const venues = await instrumentVenues(context, { fund: a.fund })
        if (venues.length === 0)
          return fail(
            `No venue found for "${a.fund}". The name has to be the exact one search_instruments returned, not a shortened version.`,
          )
        return ok(
          venues.map((venue) => ({
            reference: venue.reference,
            venue: venue.venue ?? undefined,
            price: venue.price ? Number(venue.price.amount) : undefined,
            currency: venue.currency ?? undefined,
            unavailable: venue.available ? undefined : `priced in ${venue.currency}, not holdable yet`,
          })),
        )
      }),
  )
}
