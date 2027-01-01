/**
 * What a person holds: what it cost, what it is worth, and how that moved.
 *
 * - cost.ts walks the purchases and the sales: quantity held, average cost,
 *   value and gain of each line, and whether a sale goes uncovered.
 * - series.ts gives the worth of everything held day by day, and sums up how a
 *   portfolio moved over a window.
 * - masses.ts groups the holdings by nature, with their totals.
 * - vocabulary.ts holds the closed values and the orders of the lists, without
 *   the database.
 *
 * It computes from rows already read and has no table. Amounts, prices and
 * quantities come in and go out as decimal texts, in euros.
 */
export { type Holding, holdingsOf, inOrder, lowestOf, type Trade, totalOf } from './cost.ts'
export * from './masses.ts'
export * from './series.ts'
export * from './vocabulary.ts'
