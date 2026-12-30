/**
 * What a person owns and what moves: their accounts, the actors they deal
 * with, their categories, their cards, every movement of money, and the checks
 * that hold it all against the bank. The balance of an account is defined here
 * and nowhere else.
 *
 * This module depends on no other. What another one attaches to a movement or
 * to an actor is not read here.
 */
export {
  ACCOUNT_BEHAVIORS,
  type AccountBehavior,
  DAY_SHIFTS,
  type DayShift,
  DEBIT_MODES,
  type DebitMode,
  MOVEMENT_KINDS,
  type MovementKind,
} from './vocabulary.ts'
