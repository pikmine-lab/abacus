import { contextFor, createAccount, searchInstruments } from '@abacus/application'
import { DomainError } from '@abacus/core/domain/errors'
import { resolveSort } from '@abacus/core/domain/sort'
import {
  assetHistory,
  assetPrices,
  correctOperation,
  DEFAULT_OPERATION_SORT,
  DEFAULT_POSITION_SORT,
  declareAsset,
  deleteOperation,
  editAsset,
  holdingsByNature,
  listAssets,
  listOperations,
  OPERATION_SORTS,
  POSITION_SORTS,
  portfolio,
  positions,
  recordOperations,
  refreshQuotes,
  setManualPrice,
  stopFollowing,
  valuationHistory,
} from '@abacus/core/services/investments'
import {
  type DeclaredOperation,
  eur,
  type InvestmentRefusal,
  type OperationChanges,
  type OperationRef,
  type Steps,
} from '@abacus/use-case-language'
import { amountOf, type PreparationContext } from './context.ts'

const money = (value: string | number) => eur(Number(value).toFixed(2))
const decimal = (value: string | number) => String(Number(value))
const moneyOrNull = (value: string | number | null) => (value === null ? null : money(value))

/** The code a gesture is refused with, null once it is done: these services raise domain errors. */
async function refusalOf(gesture: Promise<void>): Promise<InvestmentRefusal | null> {
  try {
    await gesture
    return null
  } catch (error) {
    if (error instanceof DomainError) return error.code as InvestmentRefusal
    throw error
  }
}

type StoredOperation = Awaited<ReturnType<typeof listOperations>>[number]

const operationOf = (o: StoredOperation) => ({
  type: o.type,
  ...(o.quantity ? { quantity: decimal(o.quantity) } : {}),
  amount: money(o.amount),
  on: o.operatedOn,
})

export function investmentsSteps({ user, accountId }: PreparationContext): Partial<Steps> {
  async function assetId(name: string): Promise<string> {
    const asset = (await listAssets(user.id)).find((a) => a.name === name)
    if (!asset) throw new Error(`no asset named "${name}"`)
    return asset.id
  }

  async function operationId(ref: OperationRef): Promise<string> {
    const wanted = ref.asset ? await assetId(ref.asset) : null
    const found = (await listOperations(user.id)).find(
      (o) => o.type === ref.type && o.operatedOn === ref.on && o.assetId === wanted,
    )
    if (!found) throw new Error(`no ${ref.type} of ${ref.asset ?? 'the account'} on ${ref.on}`)
    return found.id
  }

  async function record(...operations: DeclaredOperation[]): Promise<void> {
    const inputs = operations.map(async ({ account, type, asset, quantity, amount, unitPrice, on }) => ({
      accountId: await accountId(account),
      assetId: asset ? await assetId(asset) : undefined,
      type,
      quantity: quantity === undefined ? undefined : Number(quantity),
      amount: amount && amountOf(amount),
      unitPrice: unitPrice && amountOf(unitPrice),
      operatedOn: on,
    }))
    await recordOperations(user.id, await Promise.all(inputs))
  }

  async function correct(ref: OperationRef, changes: OperationChanges): Promise<void> {
    const { account, amount, unitPrice, quantity, on } = changes
    await correctOperation(user.id, await operationId(ref), {
      accountId: account && (await accountId(account)),
      amount: amount && amountOf(amount),
      unitPrice: unitPrice && amountOf(unitPrice),
      quantity: quantity === undefined ? undefined : Number(quantity),
      operatedOn: on,
    })
  }

  const remove = async (ref: OperationRef) => deleteOperation(user.id, await operationId(ref))
  const forget = async (asset: string) => stopFollowing(user.id, await assetId(asset))

  return {
    async createInvestmentAccount({ name, opening, openedOn }) {
      await createAccount(await contextFor(user.id), {
        name,
        behavior: 'investment',
        openingBalance: opening?.amount,
        openedOn: opening ? (openedOn ?? '2026-01-01') : openedOn,
      })
    },
    async searchInstruments(query) {
      return (await searchInstruments(await contextFor(user.id), { query })).map((hit) => ({
        name: hit.name,
        ticker: hit.reference,
        price: { amount: Number(hit.price?.amount ?? 0).toFixed(2), currency: hit.currency ?? 'EUR' },
      }))
    },
    async followInstrument({ query, ticker, as }) {
      const hits = await searchInstruments(await contextFor(user.id), { query })
      const hit = hits.find((h) => h.reference === ticker)
      if (!hit) throw new Error(`no instrument ${ticker} found for "${query}"`)
      await declareAsset(user.id, {
        name: as,
        instrument: {
          kind: hit.kind,
          priceSource: hit.source,
          priceSourceRef: hit.reference,
          name: hit.name,
          isin: hit.isin,
        },
      })
    },
    async followUnquotedAsset({ name, nature }) {
      await declareAsset(user.id, { name, nature })
    },
    async setAssetPrice({ asset, price, on }) {
      await setManualPrice(user.id, await assetId(asset), amountOf(price), on)
    },
    async renameAsset({ asset, to }) {
      await editAsset(user.id, await assetId(asset), to)
    },
    stopFollowing: forget,
    proposeStopFollowing: (asset) => refusalOf(forget(asset)),
    async refreshPrices() {
      await refreshQuotes(user.id)
    },
    async readFollowedAssets() {
      const held = new Set((await positions(user.id)).map((p) => p.assetId))
      const prices = await assetPrices(user.id)
      return (await listAssets(user.id))
        .filter((a) => !held.has(a.id))
        .map((a) => {
          const price = prices.get(a.id)
          return { name: a.name, price: price ? money(price) : null }
        })
    },
    recordOperation: (operation) => record(operation),
    proposeOperation: (operation) => refusalOf(record(operation)),
    proposeOperations: (operations) => refusalOf(record(...operations)),
    correctOperation: correct,
    proposeCorrection: (ref, changes) => refusalOf(correct(ref, changes)),
    deleteOperation: remove,
    proposeDeletion: (ref) => refusalOf(remove(ref)),
    async readOperations({ sort, limit } = {}) {
      const assets = new Map((await listAssets(user.id)).map((a) => [a.id, a.name]))
      const order = resolveSort(OPERATION_SORTS, DEFAULT_OPERATION_SORT, sort, undefined)
      return (await listOperations(user.id, { sort: order, limit })).map((o) => ({
        ...(o.assetId ? { asset: assets.get(o.assetId) } : {}),
        ...operationOf(o),
      }))
    },
    async readPositions(sort) {
      const held = await portfolio(
        user.id,
        resolveSort(POSITION_SORTS, DEFAULT_POSITION_SORT, sort, undefined),
      )
      const several = held.filter((h) => h.positions.length > 0).length > 1
      return held.flatMap(({ account, positions }) =>
        positions.map((p) => ({
          asset: p.assetName,
          ...(several ? { account: account.name } : {}),
          quantity: decimal(p.quantity),
          averageCost: money(p.averageCost),
          price: moneyOrNull(p.price),
          value: moneyOrNull(p.value),
          gain: moneyOrNull(p.gain),
        })),
      )
    },
    async readMasses() {
      return holdingsByNature(await portfolio(user.id)).map((mass) => ({
        nature: mass.nature,
        assets: mass.positions.map((p) => p.assetName),
        value: mass.unpriced === mass.positions.length ? null : money(mass.value),
        gain: moneyOrNull(mass.gain),
        unpriced: mass.unpriced,
      }))
    },
    async readPerformance() {
      const returns = (await portfolio(user.id)).map((h) => h.totalReturn)
      return returns.includes(null) ? null : money(returns.reduce((sum, made) => sum + Number(made), 0))
    },
    async readAsset(asset) {
      const id = await assetId(asset)
      const held = (await portfolio(user.id)).flatMap((h) => h.positions.filter((p) => p.assetId === id))
      const [position, other] = held
      if (!position || other) throw new Error(`"${asset}" is held on ${held.length} accounts, not on one`)
      return {
        quantity: decimal(position.quantity),
        averageCost: money(position.averageCost),
        costBasis: money(position.costBasis),
        price: moneyOrNull(position.price),
        value: moneyOrNull(position.value),
        gain: moneyOrNull(position.gain),
        operations: (await listOperations(user.id)).filter((o) => o.assetId === id).map(operationOf),
      }
    },
    async readInvestmentAccounts() {
      return (await portfolio(user.id)).map((h) => ({
        account: h.account.name,
        cash: money(h.cash),
        value: money(h.value),
      }))
    },
    async readValuationHistory() {
      const history = await valuationHistory(user.id)
      if (!history) throw new Error('no valuation history: nothing was ever bought')
      const day = (d: typeof history.start) => ({
        on: d.day,
        value: money(d.value),
        contributions: money(d.contributions),
        performance: money(d.performance),
      })
      return { first: day(history.start), last: day(history.end) }
    },
    async readPriceHistory(asset) {
      const prices = await assetHistory(user.id, await assetId(asset))
      const point = (p: (typeof prices)[number] | undefined) => {
        if (!p) throw new Error(`no price known for "${asset}"`)
        return { on: p.quotedOn, price: money(p.price) }
      }
      return { days: prices.length, first: point(prices[0]), last: point(prices.at(-1)) }
    },
  }
}
