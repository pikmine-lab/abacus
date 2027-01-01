/**
 * What a person holds: the assets they hold or follow, what they bought and sold of
 * them, what a scheduled placement buys, what it all cost and what it is worth. The
 * cost, the gain and the daily worth are defined here and nowhere else.
 *
 * - rows.ts reads the assets, the trades and what each placement buys.
 *   `holdAssets` keeps assets as they are until the transaction ends, and
 *   `alignPlans` is for an image that knows only the column of the commitment.
 * - assets.ts declares an asset, renames it, prices it by hand and forgets it,
 *   and says what a placement buys.
 * - operations.ts records, corrects and deletes what happens inside an investment
 *   account, and refuses a sale of more than is held.
 * - portfolio.ts gives what each account and each asset comes to on a day, and the
 *   worth of it all day by day.
 * - cost.ts walks the purchases and the sales: quantity held, average cost,
 *   value and gain of each line, and whether a sale goes uncovered.
 * - series.ts gives the worth of everything held day by day, and sums up how a
 *   portfolio moved over a window.
 * - masses.ts groups the holdings by nature, with their totals.
 * - vocabulary.ts holds the closed values and the orders of the lists, without
 *   the database.
 *
 * What a gesture reads before it writes, it holds first, in one order everywhere,
 * which follows those of the commitments, of the ledger and of the recoveries: the
 * commitments by ascending id, their installments, the accounts, the card, the
 * movements, the statement, the shares, then the assets by ascending id, the
 * operations by ascending id, and last their cash entries. The module holds the
 * accounts, through `holdAccounts` of the ledger, which keeps them investment
 * accounts, then the assets and the operations; the gesture holds the rest before it
 * calls. Holding an asset keeps the quantity held of it: its operations are read after
 * that, in a query of their own.
 *
 * Amounts, prices and quantities come in and go out as decimal texts, in euros. This
 * module names no table but its own, and writes in no other: the money an operation
 * moves is given back to the gesture, which records it in the ledger, and the
 * instrument of a quoted asset is recorded in the market before the asset is
 * declared. Whoever calls it opens the transaction and gives the current day.
 */
export * from './assets.ts'
export { type Holding, holdingsOf, inOrder, lowestOf, type Trade, totalOf } from './cost.ts'
export * from './masses.ts'
export * from './operations.ts'
export * from './portfolio.ts'
export * from './rows.ts'
export * from './series.ts'
export * from './vocabulary.ts'
