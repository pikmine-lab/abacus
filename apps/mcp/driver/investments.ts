import {
  type DeclaredOperation,
  eur,
  type InvestmentRefusal,
  type Mass,
  type OperationChanges,
  type OperationRef,
  type OperationsRead,
  type OperationType,
  type PositionSort,
  type Steps,
} from '@abacus/use-case-language'
import { GUIDANCE } from '../src/refusals.ts'
import { type McpContext, ToolRefusal } from './context.ts'

const money = (value: number) => eur(value.toFixed(2))
const moneyOrNull = (value: number | null) => (value === null ? null : money(value))
// A quantity comes back as a number from the portfolio and as a decimal
// string from the operations list: both read the same once normalized.
const decimal = (value: number | string) => String(Number(value))

interface Hit {
  source: string
  reference: string
  name: string
  kind: string
  isin?: string
  price?: number
  currency?: string
}

interface ListedOperation {
  id: string
  date: string
  type: OperationType
  asset?: string
  quantity?: number | string
  amount: number
}

interface Milestone {
  day: string
  value: number
  contributions: number
  performance: number
}

interface PortfolioAccount {
  account: string
  cash: number
  value: number
  totalReturn: number | null
  masses: {
    nature: Mass['nature']
    value: number
    unrealizedGain: number | null
    positions: number
    unpricedPositions?: number
  }[]
  positions: {
    asset: string
    nature: Mass['nature']
    quantity: number
    averageCost: number
    costBasis: number
    price: number | null
    value: number | null
    unrealizedGain: number | null
  }[]
}

/**
 * The code a gesture is refused with, null once it is done. These tools refuse
 * by their text alone: the code is the one that text is written for.
 */
async function refusalOf(gesture: Promise<void>): Promise<InvestmentRefusal | null> {
  try {
    await gesture
    return null
  } catch (error) {
    const said = (error as Error).message
    const code = Object.keys(GUIDANCE).find((c) => GUIDANCE[c] === said)
    if (error instanceof ToolRefusal && code) return code as InvestmentRefusal
    throw error
  }
}

const operationOf = (o: ListedOperation) => ({
  type: o.type,
  ...(o.quantity !== undefined ? { quantity: decimal(o.quantity) } : {}),
  amount: money(o.amount),
  on: o.date,
})

export function investmentsSteps({ call }: McpContext): Partial<Steps> {
  // Nothing found is a refusal on this interface, worded for the AI: it is
  // the same answer the web gives as an empty list.
  async function search(query: string): Promise<Hit[]> {
    try {
      return await call<Hit[]>('search_instruments', { query })
    } catch (error) {
      if ((error as Error).message.startsWith('Nothing found')) return []
      throw error
    }
  }

  async function operations({ sort, limit }: OperationsRead = {}): Promise<ListedOperation[]> {
    const answer = await call<{ operations: ListedOperation[] }>('list_investment_operations', {
      sortBy: sort,
      limit,
    })
    return answer.operations
  }

  async function operationId(ref: OperationRef): Promise<string> {
    const found = (await operations()).find(
      (o) => o.type === ref.type && o.date === ref.on && o.asset === ref.asset,
    )
    if (!found) throw new Error(`no ${ref.type} of ${ref.asset ?? 'the account'} on ${ref.on}`)
    return found.id
  }

  async function portfolio(sort?: PositionSort): Promise<PortfolioAccount[]> {
    return (await call<{ accounts: PortfolioAccount[] }>('get_portfolio', { sortBy: sort })).accounts
  }

  /** The one account of a figure this interface only gives account by account: a driver adds nothing up. */
  function only(accounts: PortfolioAccount[], figure: string): PortfolioAccount {
    const [account, other] = accounts
    if (!account || other) throw new Error(`the ${figure} is given for each of ${accounts.length} accounts`)
    return account
  }

  async function history(asset: string): Promise<{ day: string; price: string }[]> {
    const answer = await call<{ days: { day: string; price: string }[] }>('manage_assets', {
      action: 'history',
      name: asset,
    })
    return answer.days
  }

  async function record(...operations: DeclaredOperation[]): Promise<void> {
    await call('record_investment_operations', {
      operations: operations.map(({ account, type, asset, quantity, amount, unitPrice, on }) => ({
        date: on,
        account,
        type,
        asset,
        quantity: quantity === undefined ? undefined : Number(quantity),
        amount: amount && Number(amount.amount),
        unitPrice: unitPrice && Number(unitPrice.amount),
      })),
    })
  }

  async function correct(ref: OperationRef, changes: OperationChanges): Promise<void> {
    const { account, amount, unitPrice, quantity, on } = changes
    await call('fix_investment_operation', {
      operationId: await operationId(ref),
      action: 'correct',
      account,
      amount: amount && Number(amount.amount),
      unitPrice: unitPrice && Number(unitPrice.amount),
      quantity: quantity === undefined ? undefined : Number(quantity),
      date: on,
    })
  }

  async function remove(ref: OperationRef): Promise<void> {
    await call('fix_investment_operation', { operationId: await operationId(ref), action: 'delete' })
  }

  async function forget(asset: string): Promise<void> {
    await call('manage_assets', { action: 'unfollow', name: asset })
  }

  return {
    async searchInstruments(query) {
      return (await search(query)).map((hit) => ({
        name: hit.name,
        ticker: hit.reference,
        price: { amount: (hit.price ?? 0).toFixed(2), currency: hit.currency ?? 'EUR' },
      }))
    },
    async followInstrument({ query, ticker, as }) {
      const hit = (await search(query)).find((h) => h.reference === ticker)
      if (!hit) throw new Error(`no instrument ${ticker} found for "${query}"`)
      await call('manage_assets', {
        action: 'create',
        name: as,
        source: hit.source,
        reference: hit.reference,
        kind: hit.kind,
        description: hit.name,
        isin: hit.isin,
      })
    },
    async followUnquotedAsset({ name, nature }) {
      await call('manage_assets', { action: 'create', name, nature })
    },
    async setAssetPrice({ asset, price, on }) {
      await call('manage_assets', {
        action: 'set_price',
        name: asset,
        price: Number(price.amount),
        pricedOn: on,
      })
    },
    async renameAsset({ asset, to }) {
      await call('manage_assets', { action: 'rename', name: asset, newName: to })
    },
    stopFollowing: forget,
    proposeStopFollowing: (asset) => refusalOf(forget(asset)),
    async refreshPrices() {
      // Prices are refreshed as the portfolio is read: there is no other way
      // to ask for it on this interface.
      await call('get_portfolio', {})
    },
    async readFollowedAssets() {
      const assets = await call<{ name: string; status: string; price?: number }[]>('manage_assets', {
        action: 'list',
      })
      return assets
        .filter((a) => a.status === 'followed')
        .map((a) => ({ name: a.name, price: a.price === undefined ? null : money(a.price) }))
    },
    recordOperation: (operation) => record(operation),
    proposeOperation: (operation) => refusalOf(record(operation)),
    proposeOperations: (operations) => refusalOf(record(...operations)),
    correctOperation: correct,
    proposeCorrection: (ref, changes) => refusalOf(correct(ref, changes)),
    deleteOperation: remove,
    proposeDeletion: (ref) => refusalOf(remove(ref)),
    async readOperations(read) {
      return (await operations(read)).map((o) => ({
        ...(o.asset ? { asset: o.asset } : {}),
        ...operationOf(o),
      }))
    },
    async readPositions(sort) {
      const accounts = await portfolio(sort)
      const several = accounts.filter((a) => a.positions.length > 0).length > 1
      return accounts.flatMap(({ account, positions }) =>
        positions.map((p) => ({
          asset: p.asset,
          ...(several ? { account } : {}),
          quantity: decimal(p.quantity),
          averageCost: money(p.averageCost),
          price: moneyOrNull(p.price),
          value: moneyOrNull(p.value),
          gain: moneyOrNull(p.unrealizedGain),
        })),
      )
    },
    async readMasses() {
      const holding = (await portfolio()).filter((a) => a.positions.length > 0)
      if (holding.length === 0) return []
      const { masses, positions } = only(holding, 'split by nature')
      return masses.map((mass) => {
        const unpriced = mass.unpricedPositions ?? 0
        return {
          nature: mass.nature,
          assets: positions.filter((p) => p.nature === mass.nature).map((p) => p.asset),
          value: unpriced === mass.positions ? null : money(mass.value),
          gain: moneyOrNull(mass.unrealizedGain),
          unpriced,
        }
      })
    },
    async readPerformance() {
      return moneyOrNull(only(await portfolio(), 'performance').totalReturn)
    },
    async readAsset(asset) {
      // First, since it is what brings the prices up to date.
      const holding = (await portfolio()).filter((a) => a.positions.some((p) => p.asset === asset))
      const position = only(holding, `holding of "${asset}"`).positions.find((p) => p.asset === asset)!
      const price = (await history(asset)).at(-1)?.price
      return {
        quantity: decimal(position.quantity),
        averageCost: money(position.averageCost),
        costBasis: money(position.costBasis),
        price: price === undefined ? null : money(Number(price)),
        value: moneyOrNull(position.value),
        gain: moneyOrNull(position.unrealizedGain),
        operations: (await operations()).filter((o) => o.asset === asset).map(operationOf),
      }
    },
    async readInvestmentAccounts() {
      return (await portfolio()).map((a) => ({
        account: a.account,
        cash: money(a.cash),
        value: money(a.value),
      }))
    },
    async readValuationHistory() {
      const { start, end } = await call<{ start: Milestone; end: Milestone }>('get_portfolio_history', {})
      const day = (m: Milestone) => ({
        on: m.day,
        value: money(m.value),
        contributions: money(m.contributions),
        performance: money(m.performance),
      })
      return { first: day(start), last: day(end) }
    },
    async readPriceHistory(asset) {
      const days = await history(asset)
      const point = (p: { day: string; price: string } | undefined) => {
        if (!p) throw new Error(`no price known for "${asset}"`)
        return { on: p.day, price: money(Number(p.price)) }
      }
      return { days: days.length, first: point(days[0]), last: point(days.at(-1)) }
    },
  }
}
