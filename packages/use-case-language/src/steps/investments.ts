import type { RefusalCode } from '@abacus/platform'
import type { Money } from '../index.ts'

/** What a market search finds: a listed instrument, its ticker, and its price in the currency it is quoted in. */
export interface FoundInstrument {
  name: string
  ticker: string
  price: Money
}

/** What no market quotes is read under the nature its holder gives it. */
export type AssetNature = 'equity' | 'fund' | 'bond' | 'real_estate' | 'other'

export type OperationType = 'buy' | 'sell' | 'dividend' | 'fee'

/** Why an asset or an operation is refused: some of these codes are not in the register of refusals. */
export type InvestmentRefusal = RefusalCode | 'oversold' | 'asset_has_operations' | 'asset_has_plans'

/**
 * Something that happened inside an investment account. A quantity is a
 * decimal string ("10", "12.5"), only on a purchase or a sale; an account fee
 * is about no asset.
 */
export interface Operation {
  account: string
  type: OperationType
  asset?: string
  quantity?: string
  amount: Money
  on: string
}

/**
 * An operation as the person declares it: by what left or entered the account,
 * or, for a purchase or a sale, by the price of one unit.
 */
export type DeclaredOperation = Omit<Operation, 'amount'> &
  ({ amount: Money; unitPrice?: never } | { unitPrice: Money; amount?: never })

/** What a correction changes of an operation: its total, or the price of one unit it follows from. */
export interface OperationChanges {
  account?: string
  amount?: Money
  unitPrice?: Money
  quantity?: string
  on?: string
}

/** What the holdings are ordered on. */
export type PositionSort = 'name' | 'quantity' | 'price' | 'value' | 'gain'

/**
 * How the list of operations is ordered, and where it is cut once ordered:
 * absent, the most recent first and all of them.
 */
export interface OperationsRead {
  sort?: 'date' | 'type' | 'asset' | 'quantity' | 'amount'
  limit?: number
}

/** Which operation a correction or a deletion is about: the person names it by what it was. */
export interface OperationRef {
  type: OperationType
  asset?: string
  on: string
}

/** An asset followed, not held, with its last known price in euros, or null when it has none. */
export interface FollowedAsset {
  name: string
  price: Money | null
}

/**
 * A holding: its weighted average cost per unit, order fees included, and,
 * at the last known price in euros, what it is worth and its unrealized gain;
 * those three are null when it has no price. The account it is on is said only
 * when several accounts hold something: with one, every line would repeat it.
 */
export interface Position {
  asset: string
  account?: string
  quantity: string
  averageCost: Money
  price: Money | null
  value: Money | null
  gain: Money | null
}

/**
 * The holdings of one nature together: which ones, in the order they are read,
 * what they are worth, and their unrealized gain. Without a price a holding
 * adds nothing to the worth, and the gain is null; the worth is null too when
 * none of them has one.
 */
export interface Mass {
  nature: AssetNature | 'crypto'
  assets: string[]
  value: Money | null
  gain: Money | null
  /** How many of them have no price. */
  unpriced: number
}

/** A holding read on its own: its figures, what it cost in all, and what happened on it, most recent first. */
export interface AssetView {
  quantity: string
  averageCost: Money
  costBasis: Money
  price: Money | null
  value: Money | null
  gain: Money | null
  operations: Omit<Operation, 'account' | 'asset'>[]
}

/** An investment account: its cash, and what it is worth with its holdings. */
export interface InvestmentAccountValue {
  account: string
  cash: Money
  value: Money
}

/** One day of the portfolio: what it was worth, what had been put in, and the difference. */
export interface ValuationDay {
  on: string
  value: Money
  contributions: Money
  performance: Money
}

/** The price of an asset on one day, in euros. */
export interface PricePoint {
  on: string
  price: Money
}

/** The steps of assets, operations, prices, portfolio, instruments. */
export interface InvestmentsSteps {
  createInvestmentAccount(input: { name: string; opening?: Money; openedOn?: string }): Promise<void>
  searchInstruments(query: string): Promise<FoundInstrument[]>
  /** Follows the instrument a search for `query` finds under that ticker, held under the name `as`. */
  followInstrument(input: { query: string; ticker: string; as: string }): Promise<void>
  /** Follows something no market quotes, priced by hand. */
  followUnquotedAsset(input: { name: string; nature: AssetNature }): Promise<void>
  setAssetPrice(input: { asset: string; price: Money; on: string }): Promise<void>
  renameAsset(input: { asset: string; to: string }): Promise<void>
  stopFollowing(asset: string): Promise<void>
  /** Asks to forget an asset: the code of the refusal, or null once forgotten. */
  proposeStopFollowing(asset: string): Promise<InvestmentRefusal | null>
  /** Brings the prices of what the person holds or follows up to date, as far as the market allows. */
  refreshPrices(): Promise<void>
  readFollowedAssets(): Promise<FollowedAsset[]>
  recordOperation(operation: DeclaredOperation): Promise<void>
  /** Declares an operation: the code of the refusal, or null once declared. */
  proposeOperation(operation: DeclaredOperation): Promise<InvestmentRefusal | null>
  /** Declares several operations as one: the code of the refusal, or null once all are declared. */
  proposeOperations(operations: DeclaredOperation[]): Promise<InvestmentRefusal | null>
  correctOperation(operation: OperationRef, changes: OperationChanges): Promise<void>
  /** Corrects an operation: the code of the refusal, or null once corrected. */
  proposeCorrection(operation: OperationRef, changes: OperationChanges): Promise<InvestmentRefusal | null>
  deleteOperation(operation: OperationRef): Promise<void>
  /** Deletes an operation: the code of the refusal, or null once deleted. */
  proposeDeletion(operation: OperationRef): Promise<InvestmentRefusal | null>
  /**
   * The operations, without the account each was on. An interface that always
   * cuts the list at its own length refuses to read another.
   */
  readOperations(read?: OperationsRead): Promise<Omit<Operation, 'account'>[]>
  /** The holdings, the one worth the most first unless told otherwise. */
  readPositions(sort?: PositionSort): Promise<Position[]>
  /**
   * The holdings by nature, the mass worth the most first. Refused by an
   * interface that only totals them account by account when several hold some.
   */
  readMasses(): Promise<Mass[]>
  /**
   * What the placements made over what was put into them, dividends and fees
   * included; null while a holding has no price. Same limit as the masses.
   */
  readPerformance(): Promise<Money | null>
  /** A holding, on the page or in the readings of its own. Refused when several accounts hold it. */
  readAsset(asset: string): Promise<AssetView>
  readInvestmentAccounts(): Promise<InvestmentAccountValue[]>
  /** The valuation history over everything since the first operation: its first and its last day. */
  readValuationHistory(): Promise<{ first: ValuationDay; last: ValuationDay }>
  /** Every venue quoting the fund a search finds first: its ticker, its place and its price. */
  readVenuesOf(query: string): Promise<{ ticker: string; venue: string; price: Money }[]>
  /** The price history of a holding, as its own page draws it: how many days are known, the first and the last. */
  readPriceHistory(asset: string): Promise<{ days: number; first: PricePoint; last: PricePoint }>
}
