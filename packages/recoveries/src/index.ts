/**
 * What comes back on what a person spends: the shares others owe, their refunds,
 * the money received for a commitment before it is paid, and so what an expense
 * really costs. That net is defined here and nowhere else.
 *
 * - net.ts computes it from rows already read: what came back on each expense,
 *   what is left of each reserve and what it gives back in the end, what covers
 *   the installments of a financing.
 * - attribution.ts says to which occurrences the money received goes first.
 * - vocabulary.ts says where a claim stands and what a share comes to, without
 *   the database.
 *
 * It reaches no database: whoever calls it reads the movements with
 * `settledMovements` of `@abacus/ledger` and the commitments with `occurrencesOf`
 * of `@abacus/commitments`, and gives the current day.
 */
export * from './attribution.ts'
export * from './net.ts'
export * from './vocabulary.ts'
