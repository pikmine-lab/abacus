import type { RefusalCode } from '@abacus/platform'
import type { Money } from '../index.ts'

/**
 * A movement as the person points at it: the day it happened and who it was
 * with, the payee of an expense, the payer of an income, the account a
 * transfer went to. A case never declares two movements a pointer would mix up.
 */
export interface MovementRef {
  counterparty: string
  on: string
}

/** One person owing part of an expense back. */
export interface ShareOwed {
  debtor: string
  amount: Money
}

/** What a movement is tied to, each absent when it has none. */
export interface MovementLinks {
  /** The activity it belongs to. */
  activity?: string
  /** The commitment it is tied to: an occurrence of it, money received for it, a refund on it. */
  commitment?: string
  /** The reference of the invoice an income pays. */
  invoice?: string
  /** What wrote it: a confirmed occurrence of a commitment, or the settling of a balance check gap. */
  origin?: 'commitment' | 'balanceCheck'
}

/** Where an advanced expense stands across its shares, or the incomes that paid one back. */
export type AdvanceSide = 'open' | 'settled' | 'written_off' | 'refunds'

/**
 * What the movement list is narrowed to, and how it is ordered: each criterion
 * absent leaves everything in, and those given apply together. Everything is
 * named the way the person names it.
 */
export type MovementFilter = {
  kind?: 'expense' | 'income' | 'transfer'
  /** The movements of that account, on either side of a transfer. */
  account?: string
  actor?: string
  /** `null`: the expenses and incomes left to categorise. */
  category?: string | null
  /** `null`: what belongs to no activity, transfers included. */
  activity?: string | null
  advances?: AdvanceSide
  /** Free text, every word of which must be found on the movement. */
  search?: string
  /** What the window selects on: the day the money moved, or the month the movement is about. Absent, the reading the person counts in. */
  reading?: 'cash' | 'accrual'
  /** Absent, the date. */
  sort?: 'date' | 'counterparty' | 'account' | 'category' | 'amount'
  /** Absent, the way that criterion opens on. */
  direction?: 'asc' | 'desc'
} & (
  | { from: string; to: string }
  // Both ends or none: the web knows no window open on one side.
  | { from?: never; to?: never }
)

/** A movement as a line of the list: its amount carries no sign. */
export interface MovementLine {
  on: string
  /** As a `MovementRef` names it: a transfer reads by the account it went to. */
  counterparty: string
  amount: Money
}

/** What the list says came back on an expense, each absent when nothing did. */
export interface ListedReturns {
  /**
   * What came back on its shares that are over, paid back or written off. Of
   * one still awaited, the claim says what is left.
   */
  refunded?: Money
  /** What an occurrence of a commitment drew from the money received for it. */
  drawn?: Money
}

/** The steps of movements and their links. */
export interface LedgerSteps {
  declareExpense(input: { account: string; amount: Money; payee: string; on: string }): Promise<void>
  /** An expense paid in another currency, with the euros the bank really debited for it. */
  declareForeignExpense(input: {
    account: string
    paid: Money
    debited: Money
    payee: string
    on: string
  }): Promise<void>
  /** An expense that counts in the balance of its account and in no total nor analysis. */
  declareGhostExpense(input: { account: string; amount: Money; payee: string; on: string }): Promise<void>
  declareIncome(input: { account: string; amount: Money; payer: string; on: string }): Promise<void>
  declareTransfer(input: { from: string; to: string; amount: Money; on: string }): Promise<void>
  /** An expense paid for others too: each share is what one person owes back of it. */
  declareSharedExpense(input: {
    account: string
    amount: Money
    payee: string
    on: string
    shares: ShareOwed[]
    /** Everyone paid their share back that same day: the incomes are declared with the expense. */
    refundedNow?: boolean
  }): Promise<void>
  /** An income from a debtor, declared as paying back their share of an expense. */
  declareRefund(input: {
    account: string
    amount: Money
    debtor: string
    on: string
    refunds: MovementRef
  }): Promise<void>
  /**
   * An income declared as paying one person's claim back, whoever it comes
   * from: the code of the refusal, or null once declared.
   */
  declareClaimPayment(input: {
    account: string
    amount: Money
    payer: string
    on: string
    claim: { expense: MovementRef; debtor: string }
  }): Promise<RefusalCode | null>
  /** An income already declared turns out to pay an expense back: whoever paid it owed that much of it. */
  linkRefund(input: { refund: MovementRef; refunds: MovementRef }): Promise<void>
  correctMovementAmount(input: { movement: MovementRef; amount: Money }): Promise<void>
  deleteMovement(movement: MovementRef): Promise<void>
  /** The income no longer pays back anything: it is a plain income again. */
  unlinkRefund(refund: MovementRef): Promise<void>
  /** What was spent at a payee over a month, net of the refunds received. */
  readNetSpent(input: { payee: string; month: string }): Promise<Money>
  /** Files a movement under one of the person's categories. */
  fileMovement(input: { movement: MovementRef; category: string }): Promise<void>
  /** States the month a movement is about, `YYYY-MM`, when it is not the one it was paid in. */
  attachMovementToMonth(input: { movement: MovementRef; month: string }): Promise<void>
  /** What a movement is tied to, read on the movement itself. */
  readMovementLinks(movement: MovementRef): Promise<MovementLinks>
  /** What came back on an expense, read on its line of the list. */
  readListedReturns(expense: MovementRef): Promise<ListedReturns>
  /** The movements a filter keeps, all of them, in the order the list shows them. */
  readMovements(filter: MovementFilter): Promise<MovementLine[]>
  /** The start of that list: as much of it as the interface gives at once. */
  readFirstMovements(filter: MovementFilter): Promise<MovementLine[]>
  /** What follows the lines the last of these two steps read, in the same list. Empty: it was the end. */
  readNextMovements(): Promise<MovementLine[]>
}
