/**
 * What comes back on what a person spends: the shares others owe, their refunds,
 * the money received for a commitment before it is paid, and so what an expense
 * really costs. That net is defined here and nowhere else.
 *
 * - shares.ts says who owes what of an expense or of a commitment, plans how a
 *   share is paid back, writes it off or drops it.
 * - refunds.ts ties an income to the share it pays back, or to the commitment it
 *   was received for, and takes that link away. An income does one or the other.
 * - claims.ts gives what is still owed, and what each occurrence of a commitment
 *   should bring back.
 * - reading.ts gives what each expense really costs, and what a movement is tied
 *   to here.
 * - net.ts computes that net from rows already read: what came back on each
 *   expense, what is left of each reserve and what it gives back in the end, what
 *   covers the installments of a financing.
 * - attribution.ts says to which occurrences the money received goes first.
 * - vocabulary.ts says where a claim stands and what a share comes to, without
 *   the database.
 * - `sharesOn` reads shares with what came back on each, and `plansOf` their
 *   plans. `restoreLinks` is for the catch-up that runs when an interface starts.
 *
 * What a gesture reads before it writes, it holds first, in one order
 * everywhere, which goes through those of the commitments and of the ledger: the
 * commitments by ascending id, then their installments, then the account or the
 * balance check, the card, the movements by ascending id, the statement, and last
 * the shares by ascending id. Holding the movement of an income keeps what it is
 * tied to, holding an expense or a commitment keeps the shares owed on it taken
 * together, and holding a share keeps its amount, its plan and what came back on
 * it. The module holds the shares, and first the incomes of one it drops; the
 * gesture holds the rest before it calls.
 *
 * `removeShare` is only complete with `mirrorRecovery` of packages/core, called for
 * each income it gives back, in the same transaction. The column of the movement
 * still names the share until then, and the database checks it at the commit: a
 * gesture that forgets one fails there, with an error of Postgres and no code,
 * and not where the share is dropped.
 *
 * This module names no table but its own. It reads the movements through
 * `@abacus/ledger` and the commitments through `@abacus/commitments`. Whoever
 * calls it opens the transaction and gives the current day.
 */
export * from './attribution.ts'
export * from './claims.ts'
export * from './net.ts'
export * from './reading.ts'
export * from './refunds.ts'
export {
  type IncomeLinks,
  type PlanLine,
  plansOf,
  restoreLinks,
  type Share,
  type ShareState,
  sharesOn,
} from './rows.ts'
export * from './shares.ts'
export * from './vocabulary.ts'
