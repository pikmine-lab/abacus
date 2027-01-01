/**
 * What a person is engaged to pay, or to be paid, until it ends: subscriptions
 * and regular incomes, financings with their schedule, and investment plans.
 * What each costs, what it owes next and what it has already paid are defined
 * here and nowhere else.
 *
 * - `commitmentOf` reads one commitment as it stands on a day, and refuses with
 *   `commitment_not_found` what is missing or someone else's. `commitmentsOf`
 *   reads several and leaves those out. `commitmentIdsOf` names all those of a
 *   person, ended ones included. `holdCommitment` holds one too, until the
 *   transaction ends.
 * - `commitmentsOnCard` counts those charged to a card, `plansFeeding` those that
 *   feed an account, and `reassignActor` gives those of an actor to another one.
 * - declare.ts creates them, changes.ts corrects and cancels them.
 * - occurrences.ts says what falls next, confirms it or skips it, and
 *   schedule.ts revises the schedule of a financing.
 * - payments.ts keeps which movement paid which commitment: `commitmentsPaidBy`
 *   goes from movements to their commitments, and `occurrencesOf` gives all that
 *   paid some of them.
 * - listing.ts lists them with their progress, and figures.ts says what they
 *   cost.
 *
 * What a gesture reads before it writes, it holds first, in one order
 * everywhere, which starts before the one of the ledger: the commitment, then
 * its installments, then the account or the balance check, the card, the
 * movement, the payment and the statement. Several commitments are held by
 * ascending id, and so are several movements to delete.
 *
 * This module names no table but its own. It reads the ledger through
 * `@abacus/ledger` and the rates through `@abacus/market`. Whoever calls it
 * opens the transaction and gives the current day. The activity of a commitment,
 * the asset a plan buys and the shares others owe on it are not read here.
 */
export * from './changes.ts'
export * from './declare.ts'
export * from './figures.ts'
export * from './listing.ts'
export * from './occurrences.ts'
export * from './payments.ts'
export {
  type Commitment,
  commitmentIdsOf,
  commitmentOf,
  commitmentsOf,
  commitmentsOnCard,
  holdCommitment,
  type Installment,
  plansFeeding,
  reassignActor,
} from './rows.ts'
export * from './schedule.ts'
export * from './vocabulary.ts'
